import type { AllocationDecided } from "@trading-model/contracts/decision-events";
import type { CandleData } from "@trading-model/contracts/market-data.types";
import { expectedInputDim } from "@trading-model/model-runtime/agent/decision-events";
import { DEFAULT_MAX_EXPOSURE_FRACTION } from "@trading-model/model-runtime/env/wallet-config";
import { FEATURE_DIM } from "@trading-model/model-runtime/feature-vector-codec";
import {
	MARKET_GROUP_FIELDS,
	type MarketRecords,
} from "@trading-model/model-runtime/features/market-groups";
import {
	manifestSignals,
	type SignalSeries,
	unfedInputs,
} from "@trading-model/model-runtime/features/signal-features";
import type { ModelArtifactReader } from "@trading-model/model-runtime/model-artifact-reader";
import {
	isSupportedInterval,
	type ModelManifest,
	verifyModel,
} from "@trading-model/model-runtime/model-manifest";
import { withEncoderComponents } from "@trading-model/model-runtime/neural-network/encoder-layout";
import {
	analystView,
	replaySectors,
	type SectorNetwork,
} from "@trading-model/model-runtime/sector-replay";

type Trainer = Pick<ModelArtifactReader<ModelManifest>, "manifest" | "weights">;
type Sectors = Parameters<typeof replaySectors>[0]["sectors"];

/** Signal inputs of a manifest: keys, statistics and the asset route to read (ADR-0081 §5). */
export type SignalSpec = Exclude<
	ReturnType<typeof manifestSignals>,
	string | undefined
>;

/** The allocator, its managers and its analysts as loaded once, without candles (ADR-0076 §7). */
export interface Hierarchy {
	manifest: ModelManifest;
	network: SectorNetwork;
	replay: NonNullable<ModelManifest["replay"]>;
	sectors: {
		/** Sector model symbol (`sector.crypto`). */
		symbol: string;
		manager: SectorNetwork;
		pooling: NonNullable<ModelManifest["pooling"]>;
		assets: {
			symbol: string;
			analyst: SectorNetwork;
			/** Signal inputs of the analyst and where to read them (ADR-0081 §5). */
			signals?: SignalSpec;
			/** The analyst reads the market groups (ADR-0099): the decision reads its records. */
			marketGroups: boolean;
			/** Analyst manifest `normalization`: the decision continues its candle statistics (issue #5135). */
			normalization?: Record<string, unknown>;
			/** Analyst manifest class bounds of future return: its advices are judged on them. */
			bounds: readonly number[];
		}[];
	}[];
}

/** Market symbol of an analyst model (`analyst.BTCUSDT`). */
const marketSymbol = (analyst: string): string =>
	analyst.replace(/^analyst\./, "");

/** A weights file that fails verifyModel (sha256, length, manifest): refused, not retried. */
export class WeightsRefusedError extends Error {}

/** Reads a model and checks its weights against its manifest and the version asked (sha256). */
async function read(
	trainer: Trainer,
	ref: { symbol: string; version: string }
) {
	const [manifest, weights] = await Promise.all([
		trainer.manifest(ref.symbol, ref.version),
		trainer.weights(ref.symbol, ref.version),
	]);
	try {
		verifyModel({ model: ref, manifest, weights: weights.bytes });
	} catch (error) {
		throw new WeightsRefusedError((error as Error).message);
	}
	return {
		manifest,
		network: {
			genome: manifest.genome,
			// A copy: float32 needs 4-byte alignment, a Buffer slice may not have it.
			weights: await withEncoderComponents(
				trainer,
				manifest,
				new Float32Array(new Uint8Array(weights.bytes).buffer)
			),
		},
	};
}

const components = (manifest: ModelManifest) =>
	(manifest.components ?? []).flatMap(({ symbol, version, role }) =>
		symbol && role !== "encoder" ? [{ symbol, version }] : []
	);

/**
 * Loads the promoted allocator and the exact versions of its components, every
 * weights file verified. Answers the reason when the hierarchy must not decide:
 * allocator not admissible (ADR-0069), unsupported interval, or a component
 * the decider cannot run. A weights file that fails its sha256 throws WeightsRefusedError.
 */
export async function loadHierarchy(
	trainer: Trainer,
	ref: { symbol: string; version: string }
): Promise<Hierarchy | string> {
	const { manifest, network } = await read(trainer, ref);
	if (manifest.role !== "allocator") {
		return "not-allocator";
	}
	if (manifest.admission?.admissible !== true) {
		return "not-admissible";
	}
	const { replay } = manifest;
	const refs = components(manifest);
	if (refs.length === 0) {
		return "no-components";
	}
	if (
		replay === undefined ||
		!isSupportedInterval(replay.intervalMs) ||
		refs.length !== (manifest.components ?? []).length
	) {
		return "unsupported-interval";
	}
	const sectors: Hierarchy["sectors"] = [];
	for (const sectorRef of refs) {
		const sector = await read(trainer, sectorRef);
		const analysts = components(sector.manifest);
		if (sector.manifest.role !== "sector" || analysts.length === 0) {
			return "no-components";
		}
		const assets = [];
		for (const analystRef of analysts) {
			const analyst = await read(trainer, analystRef);
			const signals = manifestSignals(analyst.manifest);
			if (typeof signals === "string") {
				return signals;
			}
			const { genome } = analyst.network;
			const { marketGroups } = expectedInputDim(
				genome.rl.horizon,
				analyst.manifest.features?.fields
			);
			const market =
				FEATURE_DIM + (marketGroups ? MARKET_GROUP_FIELDS.length : 0);
			if (unfedInputs(genome.network.inputDim, market, signals?.keys)) {
				return "incompatible-features";
			}
			assets.push({
				symbol: analystRef.symbol,
				analyst: analyst.network,
				signals,
				marketGroups,
				normalization: analyst.manifest.normalization,
				bounds: analyst.manifest.genome.analyst?.bounds ?? [],
			});
		}
		sectors.push({
			symbol: sectorRef.symbol,
			manager: sector.network,
			pooling: sector.manifest.pooling ?? "mean+max",
			assets,
		});
	}
	return { manifest, network, replay, sectors };
}

/** Every market symbol the hierarchy decides. */
export const hierarchySymbols = (hierarchy: Hierarchy): string[] =>
	hierarchy.sectors.flatMap((sector) =>
		sector.assets.map((asset) => marketSymbol(asset.symbol))
	);

/** The assets of the hierarchy with signal inputs, by market symbol. */
export const hierarchySignals = (hierarchy: Hierarchy) =>
	hierarchy.sectors.flatMap((sector) =>
		sector.assets.flatMap(({ symbol, signals }) =>
			signals ? [{ symbol: marketSymbol(symbol), spec: signals }] : []
		)
	);

/**
 * Target shares of the last bar played, from `replaySectors` itself (same networks, same
 * limits, drawdown from `peak`): the weights of the replay, by construction.
 * Also answers that bar's timestamp and `growth`, the product of the bar returns after `bar` (the
 * followed state's bar): `undefined` when the window starts after it. A never-started state (`bar` 0) takes
 * the last bar only. The risk meter starts from the followed `equity` and `peak` (multiples of `capital`).
 * `sectors`: share of each sector (and `hedge`) on the bar before the last and on the last;
 * `analysts`: the view of each analyst on the last bar, from the signal its manager read.
 */
export function targetShares(input: {
	hierarchy: Hierarchy;
	candles: ReadonlyMap<string, CandleData[]>;
	capital: number;
	/** Signals read for the assets with signal inputs, by market symbol. */
	signals?: ReadonlyMap<string, SignalSeries>;
	/** Market records read for the assets with market groups, by market symbol. */
	records?: ReadonlyMap<string, MarketRecords>;
	/** Followed equity and its high-water mark, multiples of `capital`. */
	equity: number;
	peak: number;
	/** Bar the followed equity stands at. */
	bar: number;
}): {
	shares: { symbol: string; share: number }[];
	sectors: { symbol: string; before: number; after: number }[];
	analysts: AllocationDecided["analysts"];
	timestamp: number;
	growth: number | undefined;
} {
	const { hierarchy, capital } = input;
	const { replay } = hierarchy;
	const { riskLimits: limits } = hierarchy.manifest;
	const sectors: Sectors = hierarchy.sectors.map((sector) => ({
		...sector,
		assets: sector.assets.map((asset) => ({
			...asset,
			candles: input.candles.get(marketSymbol(asset.symbol)) ?? [],
			signals: input.signals?.get(marketSymbol(asset.symbol)),
			records: input.records?.get(marketSymbol(asset.symbol)),
		})),
	}));
	let last = {
		shares: [] as { symbol: string; share: number }[],
		timestamp: 0,
	};
	let held: readonly number[] = [];
	let sectorShares: readonly number[] = [];
	let signals: readonly number[][] = [];
	let first: number | undefined;
	let growth = 1;
	let before = capital;
	replaySectors({
		sectors,
		allocator: {
			network: hierarchy.network,
			limits: {
				...limits,
				maxExposureFraction:
					limits?.maxExposureFraction ?? DEFAULT_MAX_EXPOSURE_FRACTION,
				maxConcentration: limits?.maxConcentration ?? 1,
			},
		},
		testFrom: 0,
		simulator: {
			...replay.simulator,
			initialCash: capital,
			maxExposureFraction: limits?.maxExposureFraction,
		},
		peak: (input.peak / input.equity) * capital,
		onBar: ({ timestamp, targets, equity, ...bar }) => {
			held = sectorShares;
			sectorShares = bar.sectorShares;
			signals = bar.signals;
			last = {
				shares: targets.map(({ symbol, share }) => ({
					symbol: marketSymbol(symbol),
					share,
				})),
				timestamp,
			};
			first ??= timestamp;
			if (input.bar === 0) {
				growth = equity / before;
			} else if (timestamp > input.bar) {
				growth *= equity / before;
			}
			before = equity;
		},
	});
	const names = [...hierarchy.sectors.map((sector) => sector.symbol), "hedge"];
	const assets = hierarchy.sectors.flatMap((sector) =>
		sector.assets.map((asset) => ({ sector: sector.symbol, ...asset }))
	);
	return {
		...last,
		analysts: assets.map(({ sector, symbol, analyst: { genome } }, idx) => ({
			sector,
			symbol: marketSymbol(symbol),
			output: genome.analyst?.output ?? "distribution",
			...analystView(signals[idx], genome.analyst),
			horizon: genome.analyst?.horizon,
			bar: last.timestamp,
		})),
		sectors: sectorShares.map((after, idx) => ({
			symbol: names[idx],
			before: held[idx] ?? 0,
			after,
		})),
		growth: input.bar === 0 || (first ?? 0) <= input.bar ? growth : undefined,
	};
}
