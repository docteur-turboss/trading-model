import type { CandleData } from "@trading-model/contracts/market-data.types";
import {
	Cash,
	Percentage,
	Price,
	Volume,
} from "@trading-model/primitives/primitives";
import { applyInputMask } from "./agent/input-mask";
import { attentionForward } from "./attention";
import { MultiAssetWallet } from "./env/multi-asset-wallet";
import { DEFAULT_MAX_EXPOSURE_FRACTION } from "./env/wallet-config";
import { EpisodeScores } from "./episode-scores";
import {
	type CandleStep,
	candleSteps,
	contiguousCandles,
	isConsistentCandle,
} from "./features/feature-builder";
import {
	inferenceEngine,
	type PolicyGenome,
	type SimulatorParams,
} from "./replay";
import {
	barsPerYear,
	type SegmentRatios,
	segmentRatios,
} from "./replay-metrics";

/** Outputs of a sector manager network, per asset: asset score, sector exposure. */
const MANAGER_OUTPUT_DIM = 2;

/** How the manager sees across assets: the mean, or the mean and the max of every signal field. */
export type PoolingMode = "mean" | "mean+max" | "attention";

/** Attention pooling (ADR-0076 step 6): heads and their weights, see `attentionForward`. */
export interface AttentionPooling {
	heads: number;
	weights: ArrayLike<number>;
}

const sigmoid = (value: number) => 1 / (1 + Math.exp(-value));

function softmax(values: readonly number[]): number[] {
	const top = Math.max(...values);
	const exps = values.map((value) => Math.exp(value - top));
	const total = exps.reduce((sum, value) => sum + value, 0);
	return exps.map((value) => value / total);
}

/**
 * Signal of an analyst (ADR-0076 §3): the distribution of its raw outputs over
 * its classes of future return, padded with zeros to `width`.
 */
export function toAssetSignal(
	output: ArrayLike<number>,
	width = output.length
): number[] {
	if (output.length < 2 || output.length > width) {
		throw new Error(
			`analyst outputs 2 to ${width} classes, got ${output.length}`
		);
	}
	const shares = softmax(Array.from(output));
	return [...shares, ...new Array<number>(width - shares.length).fill(0)];
}

/** Input size of the manager network: the asset's own signal plus the pooled view. */
export const managerInputDim = (
	width: number,
	pooling: PoolingMode,
	heads = 0
): number =>
	width * (pooling === "mean" ? 2 : pooling === "mean+max" ? 3 : 1 + heads);

/** Permutation-invariant view of the group: per field the mean (and the max). */
export function poolSignals(
	signals: readonly number[][],
	pooling: PoolingMode,
	attention?: AttentionPooling
): number[] {
	if (pooling === "attention") {
		if (!attention || attention.heads < 1) {
			throw new Error("attention pooling needs heads >= 1 and weights");
		}
		return attentionForward([...signals], attention.weights, attention.heads)
			.pooled;
	}
	const perClass = (reduce: (values: number[]) => number) =>
		signals[0].map((_, field) => reduce(signals.map((row) => row[field])));
	const mean = perClass(
		(values) => values.reduce((sum, value) => sum + value, 0) / values.length
	);
	return pooling === "mean"
		? mean
		: [...mean, ...perClass((values) => Math.max(...values))];
}

/** Weights in the sector (sum 1) and exposure of the sector in (0, 1), from the manager's outputs per asset. */
export function sectorDecision(outputs: readonly ArrayLike<number>[]): {
	weights: number[];
	exposure: number;
} {
	return {
		weights: softmax(outputs.map((out) => out[0])),
		exposure:
			outputs.reduce((sum, out) => sum + sigmoid(out[1]), 0) / outputs.length,
	};
}

/** A trained network and the genes it needs to be run. */
export interface SectorNetwork {
	genome: PolicyGenome;
	weights: Float32Array;
}

interface Target {
	symbol: string;
	/** Open of the next bar; absent on the last bar: no trade. */
	fill: number | undefined;
	/** Share of the equity to hold in the asset. */
	share: number;
	price: number;
}

/** Sells what is above the target, then buys what is below it, at the next open. */
function rebalance(wallet: MultiAssetWallet, targets: readonly Target[]): void {
	const equity = Number(wallet.valuation());
	const moves = targets
		.filter((item) => item.fill !== undefined)
		.map((item) => ({
			...item,
			delta:
				(item.share * equity) / item.price -
				Number(wallet.position(item.symbol)),
		}));
	for (const move of moves.filter((item) => item.delta < 0)) {
		wallet.sell(
			move.symbol,
			Volume.of(-move.delta),
			Price.of(move.fill as number)
		);
	}
	for (const move of moves.filter((item) => item.delta > 0)) {
		wallet.buy(
			move.symbol,
			Volume.of(move.delta),
			Price.of(move.fill as number)
		);
	}
}

/** Limits the allocator trains under and production clips to (ADR-0076 §8, Q3). */
export interface AllocatorLimits {
	/** Largest invested share of the equity. */
	maxExposureFraction: number;
	/** Largest share of the equity in one sector. */
	maxConcentration: number;
}

/** Allocator inputs besides the sectors' views: the two limits. */
const LIMIT_INPUTS = 2;

/**
 * Input size of the allocator network: per sector the pooled mean signal (of
 * the sector's width) and the manager's exposure, then the limits.
 */
export const allocatorInputDim = (widths: readonly number[]): number =>
	widths.reduce((sum, width) => sum + width + 1, LIMIT_INPUTS);

/**
 * Sector shares of the equity from the allocator's raw outputs (one per
 * sector, then cash): softmax, each share clipped to the concentration limit,
 * the total scaled to the exposure limit. Holds for any finite output; throws
 * on a non-finite output or a limit outside [0, 1].
 */
export function clipAllocation(
	outputs: ArrayLike<number>,
	limits: AllocatorLimits
): number[] {
	const raw = Array.from(outputs);
	const { maxExposureFraction: exposure, maxConcentration: concentration } =
		limits;
	if (
		!(
			raw.every(Number.isFinite) &&
			raw.length > 1 &&
			exposure >= 0 &&
			exposure <= 1 &&
			concentration >= 0 &&
			concentration <= 1
		)
	) {
		throw new Error("allocator output or limits are not finite shares");
	}
	const capped = softmax(raw)
		.slice(0, -1)
		.map((value) => Math.min(value, limits.maxConcentration));
	const invested = capped.reduce((sum, value) => sum + value, 0);
	const scale =
		invested > limits.maxExposureFraction
			? limits.maxExposureFraction / invested
			: 1;
	return capped.map((value) => value * scale);
}

/**
 * Replays sectors (ADR-0076 §3, §7) on one shared-cash portfolio, filling at
 * the next bar's open (ADR-0066): analysts read their own asset, each manager
 * pools its analysts' signals and picks weights and exposure. A sector's signal
 * width is the largest output of its analysts. One sector and
 * no allocator: the manager's exposure is the share. Several sectors: the
 * allocator picks the sector shares and the cash, clipped to its limits. Only
 * the bars every asset has, from `testFrom`, are played. Throws when a
 * network does not fit, or when assets share fewer than 2 bars.
 */
export function replaySectors(input: {
	sectors: readonly {
		assets: readonly {
			symbol: string;
			analyst: SectorNetwork;
			candles: CandleData[];
		}[];
		manager: SectorNetwork;
		pooling: PoolingMode;
		/** Required with `pooling: "attention"`. */
		attention?: AttentionPooling;
	}[];
	allocator?: { network: SectorNetwork; limits: AllocatorLimits };
	testFrom: number;
	simulator: SimulatorParams;
}): SegmentRatios & { feesPaid: number; executionCostPaid: number } {
	const { sectors, allocator, simulator } = input;
	const widths = sectors.map((sector) =>
		Math.max(
			...sector.assets.map((asset) => asset.analyst.genome.network.outputDim)
		)
	);
	for (const [idx, sector] of sectors.entries()) {
		const managerNet = sector.manager.genome.network;
		if (
			managerNet.inputDim !==
			managerInputDim(widths[idx], sector.pooling, sector.attention?.heads)
		) {
			throw new Error("manager input size does not match the pooling mode");
		}
		if (managerNet.outputDim !== MANAGER_OUTPUT_DIM) {
			throw new Error(`manager outputs ${MANAGER_OUTPUT_DIM} values`);
		}
	}
	if (allocator) {
		const net = allocator.network.genome.network;
		if (
			net.inputDim !== allocatorInputDim(widths) ||
			net.outputDim !== sectors.length + 1
		) {
			throw new Error("allocator network does not fit the sectors");
		}
	} else if (sectors.length !== 1) {
		throw new Error("several sectors need an allocator");
	}
	const assets = sectors.flatMap((sector) => sector.assets);
	const stepsOf = assets.map(
		(asset) =>
			new Map<number, CandleStep>(
				candleSteps(contiguousCandles(asset.candles.filter(isConsistentCandle)))
					.filter((step) => step.timestamp >= input.testFrom)
					.map((step) => [step.timestamp, step])
			)
	);
	const timestamps = [...(stepsOf[0]?.keys() ?? [])]
		.filter((ts) => stepsOf.every((steps) => steps.has(ts)))
		.sort((left, right) => left - right);
	if (timestamps.length < 2) {
		throw new Error("assets share fewer than 2 bars on the test segment");
	}
	const analysts = assets.map((asset) =>
		inferenceEngine(asset.analyst.genome.network, asset.analyst.weights)
	);
	const managers = sectors.map((sector) =>
		inferenceEngine(sector.manager.genome.network, sector.manager.weights)
	);
	const allocatorEngine = allocator
		? inferenceEngine(
				allocator.network.genome.network,
				allocator.network.weights
			)
		: undefined;
	const wallet = new MultiAssetWallet(
		{
			initialCash: Cash.of(simulator.initialCash),
			initialPrice: Price.of(1),
			feeRate: Percentage.of(simulator.feeRate),
			executionCostRate: Percentage.of(simulator.executionCostRate),
			maxExposureFraction:
				simulator.maxExposureFraction ?? DEFAULT_MAX_EXPOSURE_FRACTION,
		},
		assets.map((asset) => asset.symbol)
	);
	const starts = sectors.map((_, idx) =>
		sectors.slice(0, idx).reduce((sum, item) => sum + item.assets.length, 0)
	);
	const curve: number[] = [];
	let lastValuation = simulator.initialCash;
	for (const ts of timestamps) {
		const steps = stepsOf.map((map) => map.get(ts) as CandleStep);
		assets.forEach((asset, idx) => {
			wallet.setPrice(asset.symbol, steps[idx].price);
		});
		const outputs = analysts.map((engine, idx) => {
			const network = assets[idx].analyst.genome.network;
			const market = applyInputMask(
				steps[idx].features.toFloat32Array(),
				network.inputMask
			);
			// An analyst observes no position: inputs past the market features stay 0.
			const padded = new Float32Array(network.inputDim);
			padded.set(market.subarray(0, network.inputDim));
			return engine.forward(padded).output.slice();
		});
		const decided = sectors.map((sector, idx) => {
			const own = outputs
				.slice(starts[idx], starts[idx] + sector.assets.length)
				.map((output) => toAssetSignal(output, widths[idx]));
			const pooled = poolSignals(own, sector.pooling, sector.attention);
			return {
				pooled,
				...sectorDecision(
					own.map(
						(signal) =>
							managers[idx].forward(Float32Array.from([...signal, ...pooled]))
								.output
					)
				),
			};
		});
		const sectorShares =
			allocator && allocatorEngine
				? clipAllocation(
						allocatorEngine.forward(
							Float32Array.from([
								...decided.flatMap((sector, idx) => [
									...sector.pooled.slice(0, widths[idx]),
									sector.exposure,
								]),
								allocator.limits.maxExposureFraction,
								allocator.limits.maxConcentration,
							])
						).output,
						allocator.limits
					)
				: [decided[0].exposure];
		rebalance(
			wallet,
			decided.flatMap((sector, sectorIdx) =>
				sector.weights.map((weight, pos) => {
					const idx = sectors
						.slice(0, sectorIdx)
						.reduce((sum, item) => sum + item.assets.length, pos);
					return {
						symbol: assets[idx].symbol,
						fill: steps[idx].fillPrice,
						share: weight * sectorShares[sectorIdx],
						price: steps[idx].price,
					};
				})
			)
		);
		// After the rebalance, so its costs count, on the last bar traded too.
		const valuation = Number(wallet.valuation());
		curve.push(valuation - lastValuation);
		lastValuation = valuation;
	}
	const marks = timestamps.map((timestamp) => ({
		timestamp,
		price: (stepsOf[0].get(timestamp) as CandleStep).price,
	}));
	return {
		...segmentRatios(new EpisodeScores(curve), barsPerYear(marks) ?? 1, marks),
		...wallet.costsPaid,
	};
}
