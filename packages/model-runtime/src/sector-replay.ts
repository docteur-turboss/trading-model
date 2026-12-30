import type { CandleData } from "@trading-model/contracts/market-data.types";
import { Price, Volume } from "@trading-model/primitives/primitives";
import { DAY_MS } from "@trading-model/primitives/time";
import {
	barMove,
	type DecisionGenome,
	eventStrength,
	strongestEvents,
} from "./agent/decision-events";
import { applyInputMask } from "./agent/input-mask";
import { MultiAssetWallet } from "./env/multi-asset-wallet";
import { FINANCING_RATE_PER_YEAR } from "./env/wallet-config";
import { EpisodeScores } from "./episode-scores";
import type { CandleStep } from "./features/feature-builder";
import type { MarketRecords } from "./features/market-groups";
import type { SignalSeries } from "./features/signal-features";
import {
	type AnalystOutput,
	cleanCandles,
	inferenceEngine,
	type PolicyGenome,
	replaySteps,
	type SimulatorParams,
	simulatorWallet,
} from "./replay";
import {
	barsPerYear,
	type SegmentRatios,
	segmentRatios,
} from "./replay-metrics";
import { drain, SLICE_BARS, type Sliced } from "./sliced";

/** Outputs of a sector manager network, per asset: asset score, sector exposure. */
const MANAGER_OUTPUT_DIM = 2;

/** How the manager sees across assets: the mean, or the mean and the max of every signal field. */
export type PoolingMode = "mean" | "mean+max";

function softmax(values: readonly number[]): number[] {
	const top = Math.max(...values);
	const exps = values.map((value) => Math.exp(value - top));
	const total = exps.reduce((sum, value) => sum + value, 0);
	return exps.map((value) => value / total);
}

const sigmoid = (value: number) => 1 / (1 + Math.exp(-value));

/** Levels of the directional score a vector analyst plays; its outputs are one value per level, volatility, liquidity. */
export const SCORE_LEVELS = [-1, -0.5, 0, 0.5, 1];
/** Signal vector (#4185): score, confidence, volatility, liquidity, horizon / 24. */
const VECTOR_WIDTH = 5;

/** Fields of the signal of an analyst: what its manager is sized on. */
export const signalWidth = (genome: {
	network: { outputDim: number };
	analyst?: AnalystOutput;
}): number =>
	genome.analyst?.output === "vector" ? VECTOR_WIDTH : genome.network.outputDim;

/**
 * Signal of an analyst (ADR-0076 §3): the distribution of its raw outputs over
 * its classes of future return, or the signal vector of a vector analyst,
 * padded with zeros to `width`. Volatility and liquidity are relative to the
 * training window.
 */
export function toAssetSignal(
	output: ArrayLike<number>,
	width = output.length,
	analyst?: AnalystOutput
): number[] {
	const raw = Array.from(output);
	let signal: number[];
	if (analyst?.output === "vector") {
		const levels = raw.slice(0, SCORE_LEVELS.length);
		const level = levels.indexOf(Math.max(...levels));
		const [volatility, liquidity] = raw.slice(SCORE_LEVELS.length);
		signal = [
			SCORE_LEVELS[level],
			softmax(levels)[level],
			Math.max(0, volatility),
			Math.max(0, liquidity),
			analyst.horizon / 24,
		];
	} else {
		signal = softmax(raw);
	}
	if (signal.length < 2 || signal.length > width) {
		throw new Error(
			`analyst outputs 2 to ${width} classes, got ${signal.length}`
		);
	}
	return [...signal, ...new Array<number>(width - signal.length).fill(0)];
}

/**
 * View an analyst's signal ({@link toAssetSignal}) holds and its confidence, the share it
 * gives that view (owner decision, #5210): a vector analyst's score and `confidence`, else
 * the class with the largest share (index from the lowest). Says nothing of its accuracy.
 */
export function analystView(
	signal: readonly number[],
	analyst?: AnalystOutput
): { view: number; confidence: number } {
	if (analyst?.output === "vector") {
		return { view: signal[0], confidence: signal[1] };
	}
	const confidence = Math.max(...signal);
	return { view: signal.indexOf(confidence), confidence };
}

/** Input size of the manager network: the asset's own signal plus the pooled view. */
export const managerInputDim = (width: number, pooling: PoolingMode): number =>
	width * (pooling === "mean" ? 2 : 3);

/** Permutation-invariant view of the group: per field the mean (and the max). */
export function poolSignals(
	signals: readonly number[][],
	pooling: PoolingMode
): number[] {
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
	const sells = moves.filter((item) => item.delta < 0);
	for (const move of [...sells, ...moves.filter((item) => item.delta > 0)]) {
		const trade = move.delta < 0 ? "sell" : "buy";
		wallet[trade](
			move.symbol,
			Volume.of(Math.abs(move.delta)),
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
	/** Largest fall of the equity from its peak, fraction; at or above it, all cash, for good. */
	maxDrawdown?: number;
	/** 95 % historical one-bar VaR of the portfolio, fraction of the equity. */
	maxVar?: number;
	/** Above 1: one more output, an exposure multiplier in [0, maxLeverage]. */
	maxLeverage?: number;
	/** Above 0: one more output, a short on the first replayed asset in [0, maxHedgeFraction]. */
	maxHedgeFraction?: number;
}

/** Allocator inputs besides the sectors' views: the two limits. */
const LIMIT_INPUTS = 2;
/** With `maxDrawdown` or `maxVar`: both, the current drawdown and VaR. */
const RISK_INPUTS = 4;
/** One-bar returns the VaR is estimated on. */
const VAR_WINDOW = 250;

const hasRiskLimits = (limits?: AllocatorLimits) =>
	limits?.maxDrawdown !== undefined || limits?.maxVar !== undefined;

/** Outputs of the allocator: one per sector, cash, then the multiplier and the hedge its limits allow. */
export const allocatorOutputDim = (
	sectors: number,
	{ maxLeverage = 1, maxHedgeFraction = 0 }: Partial<AllocatorLimits> = {}
): number =>
	sectors + 1 + Number(maxLeverage > 1) + Number(maxHedgeFraction > 0);

const dot = (left: readonly number[], right: readonly number[]) =>
	left.reduce((sum, value, idx) => sum + value * right[idx], 0);

/** 95th percentile of the losses `shares` would have made on `history` (one row of sector returns per bar), 0 without history or loss. */
function valueAtRisk(
	shares: readonly number[],
	history: readonly number[][]
): number {
	const losses = history
		.map((row) => -dot(shares, row))
		.sort((left, right) => left - right);
	return Math.max(0, losses[Math.ceil(0.95 * losses.length) - 1] ?? 0);
}

/**
 * Input size of the allocator network: per sector the pooled mean signal (of
 * the sector's width) and the manager's exposure, then the limits.
 */
export const allocatorInputDim = (
	widths: readonly number[],
	limits?: AllocatorLimits
): number =>
	widths.reduce(
		(sum, width) => sum + width + 1,
		LIMIT_INPUTS + (hasRiskLimits(limits) ? RISK_INPUTS : 0)
	);

/**
 * Sector shares of the equity from the allocator's raw outputs (one per
 * sector, then cash): softmax, each share clipped to the concentration limit,
 * the total scaled to the exposure limit, then multiplied by the leverage
 * output; with `maxHedgeFraction` the short share follows the sector shares. Then, given the portfolio's `risk`
 * state, to `maxVar` and to 0 at `maxDrawdown`. Holds for any finite output; throws
 * on a non-finite output or a limit outside [0, 1].
 */
export function clipAllocation(
	outputs: ArrayLike<number>,
	limits: AllocatorLimits,
	risk?: { drawdown: number; history: readonly number[][] }
): number[] {
	const raw = Array.from(outputs);
	const { maxExposureFraction: exposure, maxConcentration: concentration } =
		limits;
	const { maxLeverage = 1, maxHedgeFraction = 0 } = limits;
	const sectors = raw.length - allocatorOutputDim(0, limits);
	if (
		!(
			raw.every(Number.isFinite) &&
			sectors > 0 &&
			maxLeverage >= 1 &&
			maxHedgeFraction >= 0 &&
			exposure >= 0 &&
			exposure <= 1 &&
			concentration >= 0 &&
			concentration <= 1
		)
	) {
		throw new Error("allocator output or limits are not finite shares");
	}
	const capped = softmax(raw.slice(0, sectors + 1))
		.slice(0, -1)
		.map((value) => Math.min(value, limits.maxConcentration));
	const invested = capped.reduce((sum, value) => sum + value, 0);
	const scale =
		invested > limits.maxExposureFraction
			? limits.maxExposureFraction / invested
			: 1;
	const multiplier =
		maxLeverage > 1 ? maxLeverage * sigmoid(raw[sectors + 1]) : 1;
	const shares = capped.map((value) =>
		Math.min(value * scale * multiplier, concentration)
	);
	if (maxHedgeFraction > 0) {
		shares.push(maxHedgeFraction * sigmoid(raw[raw.length - 1]));
	}
	if (!risk) {
		return shares;
	}
	if (risk.drawdown >= (limits.maxDrawdown ?? Number.POSITIVE_INFINITY)) {
		return shares.map(() => 0);
	}
	const { maxVar = Number.POSITIVE_INFINITY } = limits;
	const estimate = valueAtRisk(shares, risk.history);
	return estimate > maxVar
		? shares.map((value) => (value * maxVar) / estimate)
		: shares;
}

/**
 * One allocator decision, the same in training and replay (ADR-0076 §8):
 * `view` is each sector's signal and exposure, `history` the past one-bar
 * returns (bar, sector, asset), read with the current in-sector `weights`,
 * `held` the previous shares (see {@link clipAllocation}).
 */
export function allocate(input: {
	forward: (inputs: Float32Array) => ArrayLike<number>;
	view: readonly number[];
	limits: AllocatorLimits;
	weights: readonly number[][];
	history: readonly number[][][];
	held: readonly number[];
	drawdown: number;
}): number[] {
	const { limits, drawdown } = input;
	const inputs = [
		...input.view,
		limits.maxExposureFraction,
		limits.maxConcentration,
	];
	if (!hasRiskLimits(limits)) {
		return clipAllocation(input.forward(Float32Array.from(inputs)), limits);
	}
	const history = input.history.slice(-VAR_WINDOW).map((bar) => {
		const row = bar.map((assets, idx) => dot(input.weights[idx], assets));
		return limits.maxHedgeFraction ? [...row, -bar[0][0]] : row;
	});
	inputs.push(
		limits.maxDrawdown ?? 1,
		limits.maxVar ?? 1,
		drawdown,
		valueAtRisk(input.held, history)
	);
	return clipAllocation(input.forward(Float32Array.from(inputs)), limits, {
		drawdown,
		history,
	});
}

/**
 * Follows an equity curve against the limits. A breach is a bar losing more
 * than `maxVar`, or the bar taking the drawdown above `maxDrawdown`; each adds
 * the limit it broke to `penalty`.
 */
export function riskMeter(
	initial: number,
	limits?: AllocatorLimits,
	/** Highest equity already reached, when above `initial` (a high-water mark kept across replays). */
	start = initial
) {
	let last = initial;
	const meter = {
		peak: Math.max(initial, start),
		drawdown: 1 - initial / Math.max(initial, start),
		breaches: 0,
		penalty: 0,
		record(equity: number) {
			const { maxDrawdown, maxVar } = limits ?? {};
			if (maxVar !== undefined && 1 - equity / last > maxVar) {
				meter.breaches += 1;
				meter.penalty += maxVar;
			}
			last = equity;
			meter.peak = Math.max(meter.peak, equity);
			const before = meter.drawdown;
			meter.drawdown = 1 - equity / meter.peak;
			if (
				maxDrawdown !== undefined &&
				before <= maxDrawdown &&
				meter.drawdown > maxDrawdown
			) {
				meter.breaches += 1;
				meter.penalty += maxDrawdown;
			}
		},
	};
	return meter;
}

/** Throws when a manager or the allocator does not fit the sectors. */
function checkNetworks(
	sectors: readonly {
		pooling: PoolingMode;
		manager: SectorNetwork;
	}[],
	widths: readonly number[],
	allocator?: { network: SectorNetwork; limits: AllocatorLimits }
): void {
	for (const [idx, sector] of sectors.entries()) {
		const managerNet = sector.manager.genome.network;
		if (managerNet.inputDim !== managerInputDim(widths[idx], sector.pooling)) {
			throw new Error("manager input size does not match the pooling mode");
		}
		if (managerNet.outputDim !== MANAGER_OUTPUT_DIM) {
			throw new Error(`manager outputs ${MANAGER_OUTPUT_DIM} values`);
		}
	}
	if (allocator) {
		const net = allocator.network.genome.network;
		if (
			net.inputDim !== allocatorInputDim(widths, allocator.limits) ||
			net.outputDim !== allocatorOutputDim(sectors.length, allocator.limits)
		) {
			throw new Error("allocator network does not fit the sectors");
		}
	} else if (sectors.length !== 1) {
		throw new Error("several sectors need an allocator");
	}
}

type Engine = ReturnType<typeof inferenceEngine>;

/** Each analyst's raw output on its own asset's bar. */
function analystOutputs(
	steps: readonly CandleStep[],
	analysts: readonly Engine[],
	assets: readonly { analyst: SectorNetwork }[]
) {
	return analysts.map((engine, idx) => {
		const network = assets[idx].analyst.genome.network;
		const market = applyInputMask(
			steps[idx].features.toFloat32Array(),
			network.inputMask
		);
		// An analyst observes no position: inputs past the market features stay 0.
		const padded = new Float32Array(network.inputDim);
		padded.set(market.subarray(0, network.inputDim));
		return engine.forward(padded).output;
	});
}

/** Each sector's pooled signal, manager weights and exposure. */
function sectorDecisions(
	outputs: readonly ArrayLike<number>[],
	sectors: readonly {
		assets: readonly { analyst: SectorNetwork }[];
		pooling: PoolingMode;
	}[],
	managers: readonly Engine[],
	widths: readonly number[],
	starts: readonly number[]
) {
	return sectors.map((sector, idx) => {
		const own = outputs
			.slice(starts[idx], starts[idx] + sector.assets.length)
			.map((output, pos) =>
				toAssetSignal(
					output,
					widths[idx],
					sector.assets[pos].analyst.genome.analyst
				)
			);
		const pooled = poolSignals(own, sector.pooling);
		return {
			signals: own,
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
}

/** Target share of every asset the bar decides (all, or the `deciding` ones). */
function barTargets(
	decided: ReturnType<typeof sectorDecisions>,
	sectorShares: readonly number[],
	deciding: ReadonlySet<number> | undefined,
	bar: {
		assets: readonly { symbol: string }[];
		steps: readonly CandleStep[];
		starts: readonly number[];
	},
	hedge: number
) {
	return decided.flatMap((sector, sectorIdx) =>
		sector.weights.flatMap((weight, pos) => {
			const idx = bar.starts[sectorIdx] + pos;
			return deciding && !deciding.has(idx)
				? []
				: [
						{
							symbol: bar.assets[idx].symbol,
							fill: bar.steps[idx].fillPrice,
							share: weight * sectorShares[sectorIdx] - (idx === 0 ? hedge : 0),
							price: bar.steps[idx].price,
						},
					];
		})
	);
}

/** Prices the wallet at the bar, charges the financing, then margin-calls: true when closed out. */
function openBar(
	wallet: MultiAssetWallet,
	assets: readonly { symbol: string }[],
	steps: readonly CandleStep[],
	elapsedMs: number
) {
	assets.forEach((asset, idx) => {
		wallet.setPrice(asset.symbol, steps[idx].price);
	});
	// 365-day year: financing rate.
	wallet.finance((FINANCING_RATE_PER_YEAR * elapsedMs) / (365 * DAY_MS));
	return wallet.marginCall();
}

/** Return of every asset since the previous bar, per sector. */
function barReturns(
	steps: readonly CandleStep[],
	previous: readonly number[],
	sectors: readonly { assets: readonly unknown[] }[],
	starts: readonly number[]
) {
	return sectors.map((sector, idx) =>
		sector.assets.map((_, pos) => {
			const at = starts[idx] + pos;
			return steps[at].price / previous[at] - 1;
		})
	);
}

/** The `topK` assets with the strongest events on bar `at`. */
function decidingAssets(
	series: readonly (readonly CandleStep[])[],
	at: number,
	symbols: readonly string[],
	gene: DecisionGenome,
	topK: number
) {
	return strongestEvents(
		series.map((bars) =>
			eventStrength(
				barMove(bars, at),
				Number(bars[at].features.candle.volumeRatio),
				gene
			)
		),
		symbols,
		topK
	);
}

/** Share of each sector (and of the hedge): the allocator's pick, or the lone manager's exposure. */
function sectorSharesOf(
	decided: ReturnType<typeof sectorDecisions>,
	widths: readonly number[],
	allocator: { engine: Engine; limits: AllocatorLimits } | undefined,
	state: { history: number[][][]; held: number[]; drawdown: number }
) {
	return allocator
		? allocate({
				forward: (inputs) => allocator.engine.forward(inputs).output,
				view: decided.flatMap((sector, idx) => [
					...sector.pooled.slice(0, widths[idx]),
					sector.exposure,
				]),
				limits: allocator.limits,
				weights: decided.map((sector) => sector.weights),
				...state,
			})
		: [decided[0].exposure];
}

/**
 * Replays sectors (ADR-0076 §3, §7) on one shared-cash portfolio, filling at
 * the next bar's open (ADR-0066): analysts read their own asset, each manager
 * pools its analysts' signals and picks weights and exposure. A sector's signal
 * width is the largest output of its analysts. One sector and
 * no allocator: the manager's exposure is the share. Several sectors: the
 * allocator picks the sector shares and the cash, clipped to its limits. An
 * allocator with an `on_event` gene `topK` only moves the `topK` assets with the
 * strongest events on a bar, the others keep their position. Only
 * the bars every asset has, from `testFrom`, are played. Throws when a
 * network does not fit, or when assets share fewer than 2 bars.
 */
export function replaySectors(
	input: Parameters<typeof replaySectorsSliced>[0]
): SectorReplay {
	return drain(replaySectorsSliced(input));
}

type SectorReplay = SegmentRatios & {
	feesPaid: number;
	executionCostPaid: number;
	/** Largest fall of the equity, fraction of the initial cash (ADR-0069). */
	maxDrawdown: number;
	/** Present when limits have `maxDrawdown` or `maxVar`, see {@link riskMeter}. */
	limitBreaches?: number;
};

/** The test steps of each asset by timestamp, pausing after each asset. */
function* stepMaps(
	assets: readonly {
		candles: CandleData[];
		signals?: SignalSeries;
		records?: MarketRecords;
		normalization?: Record<string, unknown>;
	}[],
	testFrom: number
): Sliced<Map<number, CandleStep>[]> {
	const maps: Map<number, CandleStep>[] = [];
	for (const asset of assets) {
		const steps = replaySteps(cleanCandles(asset.candles), testFrom, asset);
		maps.push(new Map(steps.map((step) => [step.timestamp, step])));
		// shortcut: one asset's candleSteps (~0.3 s at full CPU on 145k bars) runs unsliced, slice it if it nears the liveness.
		yield;
	}
	return maps;
}

/** {@link replaySectors} paused every {@link SLICE_BARS} bars, to run it with `yielding`. */
export function* replaySectorsSliced(input: {
	sectors: readonly {
		assets: readonly {
			symbol: string;
			analyst: SectorNetwork;
			candles: CandleData[];
			/** Set for an analyst with signal inputs (ADR-0081 §5). */
			signals?: SignalSeries;
			/** Set for an analyst that reads the market groups (ADR-0099), with the records of the window. */
			records?: MarketRecords;
			/**
			 * Analyst manifest `normalization`, set for a decision: its `candle`
			 * statistics are continued over the window (issue #5135). Unset in an
			 * evaluation, which normalises from the window's first candle (ADR-0030).
			 */
			normalization?: Record<string, unknown>;
		}[];
		manager: SectorNetwork;
		pooling: PoolingMode;
	}[];
	allocator?: { network: SectorNetwork; limits: AllocatorLimits };
	/** Limits `limitBreaches` counts against, the allocator's by default. */
	watch?: AllocatorLimits;
	testFrom: number;
	simulator: SimulatorParams;
	/** Equity high-water mark the drawdown starts from (default: the initial cash). */
	peak?: number;
	/** Called after each bar with the target shares of every asset and the equity peak so far. */
	onBar?: (bar: {
		timestamp: number;
		targets: readonly { symbol: string; share: number }[];
		/** Share of each sector, then of the hedge when the allocator has one. */
		sectorShares: readonly number[];
		/** Signal of each analyst, sector by sector ({@link toAssetSignal}). */
		signals: readonly number[][];
		peak: number;
		/** Valuation of the portfolio after the bar. */
		equity: number;
	}) => void;
}): Sliced<SectorReplay> {
	const { sectors, allocator, simulator } = input;
	const widths = sectors.map((sector) =>
		Math.max(...sector.assets.map((asset) => signalWidth(asset.analyst.genome)))
	);
	checkNetworks(sectors, widths, allocator);
	const assets = sectors.flatMap((sector) => sector.assets);
	const stepsOf = yield* stepMaps(assets, input.testFrom);
	const timestamps = [...(stepsOf[0]?.keys() ?? [])]
		.filter((ts) => stepsOf.every((steps) => steps.has(ts)))
		.sort((left, right) => left - right);
	if (timestamps.length < 2) {
		throw new Error("assets share fewer than 2 bars on the test segment");
	}
	const series = stepsOf.map((steps) =>
		timestamps.map((ts) => steps.get(ts) as CandleStep)
	);
	yield;
	const gene = allocator?.network.genome.rl.horizon.decision;
	const eventK = gene?.mode === "on_event" ? gene.topK : undefined;
	const engine = ({ genome, weights }: SectorNetwork) =>
		inferenceEngine(genome, weights);
	const analysts = assets.map((asset) => engine(asset.analyst));
	const managers = sectors.map((sector) => engine(sector.manager));
	const allocatorEngine = allocator && engine(allocator.network);
	const { maxLeverage, maxHedgeFraction } = allocator?.limits ?? {};
	const wallet = new MultiAssetWallet(
		{ ...simulatorWallet(simulator), maxLeverage, maxHedgeFraction },
		assets.map((asset) => asset.symbol)
	);
	const starts = sectors.map((_, idx) =>
		sectors.slice(0, idx).reduce((sum, item) => sum + item.assets.length, 0)
	);
	const curve: number[] = [];
	let lastValuation = simulator.initialCash;
	const watch = input.watch ?? allocator?.limits;
	const meter = riskMeter(simulator.initialCash, watch, input.peak);
	const history: number[][][] = [];
	let held = new Array<number>(
		sectors.length + Number(Boolean(maxHedgeFraction))
	).fill(0);
	let lastPrices: number[] | undefined;
	let lastTs: number | undefined;
	for (const [at, ts] of timestamps.entries()) {
		const steps = series.map((bars) => bars[at]);
		// Closed out: nothing is reopened on this bar.
		const called = openBar(wallet, assets, steps, ts - (lastTs ?? ts));
		lastTs = ts;
		const outputs = analystOutputs(steps, analysts, assets);
		const decided = sectorDecisions(outputs, sectors, managers, widths, starts);
		if (lastPrices) {
			history.push(barReturns(steps, lastPrices, sectors, starts));
			// Only the last VAR_WINDOW rows are read (riskInput).
			if (history.length > VAR_WINDOW) {
				history.shift();
			}
		}
		lastPrices = steps.map((step) => step.price);
		const sectorShares = sectorSharesOf(
			decided,
			widths,
			allocator && allocatorEngine && { ...allocator, engine: allocatorEngine },
			{ history, held, drawdown: meter.drawdown }
		);
		held = sectorShares;
		const hedge = maxHedgeFraction ? sectorShares[sectors.length] : 0;
		const deciding =
			gene && eventK
				? decidingAssets(
						series,
						at,
						assets.map((asset) => asset.symbol),
						gene,
						eventK
					)
				: undefined;
		const targets = barTargets(
			decided,
			sectorShares,
			deciding,
			{ assets, steps, starts },
			hedge
		);
		if (!called) {
			rebalance(wallet, targets);
		}
		// After the rebalance, so its costs count, on the last bar traded too.
		const valuation = Number(wallet.valuation());
		curve.push(valuation - lastValuation);
		lastValuation = valuation;
		meter.record(valuation);
		input.onBar?.({
			timestamp: ts,
			targets,
			sectorShares,
			signals: decided.flatMap((sector) => sector.signals),
			peak: meter.peak,
			equity: valuation,
		});
		if (at % SLICE_BARS === SLICE_BARS - 1) {
			yield;
		}
	}
	const marks = timestamps.map((timestamp) => ({
		timestamp,
		price: (stepsOf[0].get(timestamp) as CandleStep).price,
	}));
	const scores = new EpisodeScores(curve);
	return {
		...segmentRatios(scores, barsPerYear(marks) ?? 1, marks),
		...wallet.costsPaid,
		maxDrawdown: scores.maxDrawdown() / simulator.initialCash,
		...(hasRiskLimits(watch) && { limitBreaches: meter.breaches }),
	};
}
