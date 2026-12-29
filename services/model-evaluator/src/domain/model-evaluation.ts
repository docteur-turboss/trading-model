import { normalizeError } from "@trading-model/contracts/errors";
import type { CandleData } from "@trading-model/contracts/market-data.types";
import { expectedInputDim } from "@trading-model/model-runtime/agent/decision-events";
import { DEFAULT_MAX_EXPOSURE_FRACTION } from "@trading-model/model-runtime/env/wallet-config";
import { FEATURE_DIM } from "@trading-model/model-runtime/feature-vector-codec";
import {
	MARKET_GROUP_FIELDS,
	type MarketRecords,
} from "@trading-model/model-runtime/features/market-groups";
import {
	type SignalSeries,
	unfedInputs,
} from "@trading-model/model-runtime/features/signal-features";
import {
	KEY_PART,
	type ModelManifest,
} from "@trading-model/model-runtime/model-manifest";
import { replayModelSliced } from "@trading-model/model-runtime/replay";
import type { SegmentRatios } from "@trading-model/model-runtime/replay-metrics";
import { replaySectorsSliced } from "@trading-model/model-runtime/sector-replay";
import { type Sliced, yielding } from "@trading-model/model-runtime/sliced";
import { z } from "zod";

/** What the evaluator reads of `training.model.published` (ADR-0049 §1.1). */
export const PublishedModel = z.looseObject({
	symbol: KEY_PART,
	version: KEY_PART,
	sha256: z.string().regex(/^[0-9a-f]{64}$/),
	admissible: z.boolean().optional(),
});
export type PublishedModel = z.infer<typeof PublishedModel>;

type ReplayWindow = NonNullable<ModelManifest["replay"]>;

/** Fees and execution cost paid over the replay, in quote currency. */
interface ReplayCosts {
	feesPaid: number;
	executionCostPaid: number;
}

/** Ratios of the greedy replay on the test segment, or why there are none (ADR-0079). */
export type ReplayOutcome =
	| {
			replay: "done";
			metrics: { policy: "greedy" } & SegmentRatios & ReplayCosts;
	  }
	| { replay: "failed"; reason: string };

export type EvaluationRecord = {
	symbol: string;
	version: string;
	evaluatedAt: string;
	weightsSha256: string;
	/** ADR-0069 verdict of the trainer, copied: the evaluator never promotes a model. */
	admissible: boolean;
} & ReplayOutcome;

/**
 * Bars closed by `window.to`, or why the analyst cannot be replayed: the bars
 * do not cover the window, or its network reads other inputs than its
 * `market` inputs and signals describe (ADR-0081 §5, ADR-0099).
 */
function windowBars(
	window: ReplayWindow,
	inputDim: number,
	candles: readonly CandleData[],
	market: number,
	signals?: SignalSeries
): CandleData[] | string {
	const unfed = unfedInputs(inputDim, market, signals?.keys);
	if (unfed) {
		return `inputs-incomplete: ${unfed}`;
	}
	const bars = candles.filter((candle) => candle.closeTimestamp <= window.to);
	return bars[0]?.timestamp === window.from &&
		bars[bars.length - 1]?.closeTimestamp === window.to
		? bars
		: "missing-candles";
}

/** Float32 needs 4-byte alignment, a Buffer slice may not have it: a copy. */
export const toFloats = (weights: Uint8Array) =>
	new Float32Array(new Uint8Array(weights).buffer);

/** A sector as the evaluator reads it: its manager and its analysts with their candles. */
export type SectorInput = Parameters<
	typeof replaySectorsSliced
>[0]["sectors"][number];

/**
 * Replays a composition (ADR-0076 §3, §7) on the test segment: every asset
 * must cover the window, else `missing-candles`; an analyst reading inputs
 * nothing describes is `inputs-incomplete`. An `allocator` manifest is played over its sectors,
 * any other manifest is the one sector.
 */
export async function compositionOutcome(
	window: ReplayWindow,
	manifest: ModelManifest,
	weights: Uint8Array,
	sectors: readonly SectorInput[],
	signal?: AbortSignal
): Promise<ReplayOutcome> {
	const loaded: SectorInput[] = [];
	for (const sector of sectors) {
		const assets: SectorInput["assets"][number][] = [];
		for (const asset of sector.assets) {
			const bars = windowBars(
				window,
				asset.analyst.genome.network.inputDim,
				asset.candles,
				FEATURE_DIM + (asset.records ? MARKET_GROUP_FIELDS.length : 0),
				asset.signals
			);
			if (typeof bars === "string") {
				return { replay: "failed", reason: bars };
			}
			assets.push({ ...asset, candles: bars });
		}
		loaded.push({ ...sector, assets });
	}
	const limits = manifest.riskLimits;
	return await greedy(
		() =>
			replaySectorsSliced({
				sectors: loaded,
				allocator:
					manifest.role === "allocator"
						? {
								network: {
									genome: manifest.genome,
									weights: toFloats(weights),
								},
								limits: {
									...limits,
									maxExposureFraction:
										limits?.maxExposureFraction ??
										DEFAULT_MAX_EXPOSURE_FRACTION,
									maxConcentration: limits?.maxConcentration ?? 1,
								},
							}
						: undefined,
				testFrom: window.testFrom,
				simulator: {
					...window.simulator,
					maxExposureFraction: limits?.maxExposureFraction,
				},
			}),
		signal
	);
}

/**
 * A replay that throws is a recorded failure, not a failed delivery. It cedes
 * the event loop every slice of bars so the liveness probe is served; an abort
 * is not a replay failure.
 */
async function greedy(
	run: () => Sliced<SegmentRatios & ReplayCosts>,
	signal?: AbortSignal
): Promise<ReplayOutcome> {
	try {
		const ratios = await yielding(run(), signal);
		return { replay: "done", metrics: { policy: "greedy", ...ratios } };
	} catch (err) {
		signal?.throwIfAborted();
		return {
			replay: "failed",
			reason: `replay-error: ${normalizeError(err).message}`,
		};
	}
}

/**
 * Replays the model greedily on the candles read for its window (ADR-0079
 * §3-4): candles closing after `to` are never used, and a window the
 * candles do not cover from `from` to `to` is `missing-candles`.
 */
export async function replayOutcome(
	window: ReplayWindow,
	{ genome, riskLimits, features }: ModelManifest,
	weights: Uint8Array,
	candles: readonly CandleData[],
	records?: MarketRecords,
	signals?: SignalSeries,
	signal?: AbortSignal
): Promise<ReplayOutcome> {
	const bars = windowBars(
		window,
		genome.network.inputDim,
		candles,
		expectedInputDim(genome.rl.horizon, features?.fields).dim,
		signals
	);
	if (typeof bars === "string") {
		return { replay: "failed", reason: bars };
	}
	return await greedy(
		() =>
			replayModelSliced({
				genome,
				weights: toFloats(weights),
				testFrom: window.testFrom,
				simulator: {
					...window.simulator,
					maxExposureFraction: riskLimits?.maxExposureFraction,
				},
				candles: bars,
				records,
				signals,
			}),
		signal
	);
}

export function toRecord(
	manifest: ModelManifest,
	now: Date,
	outcome: ReplayOutcome
): EvaluationRecord {
	return {
		symbol: manifest.symbol,
		version: manifest.version,
		evaluatedAt: now.toISOString(),
		weightsSha256: manifest.weights.sha256,
		admissible: manifest.admission?.admissible ?? false,
		...outcome,
	};
}
