import type { CandleData } from "@trading-model/contracts/market-data.types";
import type {
	Price,
	Ratio,
	Volume,
} from "@trading-model/primitives/primitives";
import { DAY_MS } from "@trading-model/primitives/time";
import { z } from "zod";
import { FeatureVector } from "../feature-vector";
import { SlidingWindowSize } from "../feature-vector-codec";
import { NormalizationStats } from "./normalization-stats";

/** A daily bar is fresh over a weekend plus a Monday holiday: Friday's close is still current on Tuesday; also the widest gap inside a daily series. */
export const DAILY_MAX_DATA_AGE_MS = 4 * DAY_MS;

/** `low`/`high` must bound `open` and `close`: features divide by `high - low`. */
export function isConsistentCandle(candle: CandleData): boolean {
	return (
		candle.low <= Math.min(candle.open, candle.close) &&
		Math.max(candle.open, candle.close) <= candle.high
	);
}

/**
 * The candles after the last gap: the series never links two candles further
 * apart than two bars (2 min), or than DAILY_MAX_DATA_AGE_MS plus one day for
 * daily bars (weekends and holidays stay inside). One missing or dropped bar is
 * tolerated, nothing is invented in its place: the next step carries a 2-bar
 * return, as a weekend does (issue #4509); a wider gap cuts the series.
 */
export function contiguousCandles(candles: CandleData[]): CandleData[] {
	let start = 0;
	for (let idx = 1; idx < candles.length; idx++) {
		const { timestamp, closeTimestamp } = candles[idx - 1];
		const barMs = closeTimestamp - timestamp + 1;
		const maxGapMs = (barMs >= DAY_MS ? DAILY_MAX_DATA_AGE_MS : barMs) + barMs;
		if (candles[idx].timestamp - timestamp > maxGapMs) {
			start = idx;
		}
	}
	return start === 0 ? candles : candles.slice(start);
}

const NORMALIZED_FIELDS = ["close", "volume", "open", "high", "low"] as const;

export type CandleNormalizers = Record<
	(typeof NORMALIZED_FIELDS)[number],
	NormalizationStats
>;

/**
 * What a candle's features read: the data known at its close, normalised with
 * statistics of that data only (ADR-0030).
 */
export interface FeatureState {
	candles: CandleData[];
	norm: { candle: CandleNormalizers };
}

/** One bar of a replay or a training window (ADR-0066). */
export interface CandleStep {
	/** Close of the bar: what the decision knows, and the wallet's mark. */
	price: Price;
	/** Open of the next bar, where the decision fills; absent on the last bar. */
	fillPrice?: Price;
	features: FeatureVector;
	timestamp: number;
	volume: number;
}

/** Candles before a step that its features read (the sliding window). */
export const FEATURE_LOOKBACK = SlidingWindowSize;

/** Features of candle `idx` from what was known at its close (ADR-0030). */
export function buildFeatures(ctx: {
	state: FeatureState;
	idx: number;
}): FeatureVector {
	const { state, idx } = ctx;
	const { candles } = state;
	const norm = state.norm.candle;
	const cur = candles[idx];
	const prev = candles[idx - 1];
	const volStd = norm.volume.getStd();
	const features = new FeatureVector();
	features.candle = {
		close: norm.close.normalize(cur.close) as Price,
		volume: norm.volume.normalize(cur.volume) as Volume,
		returnRatio: (prev && prev.close > 0
			? (cur.close - prev.close) / prev.close
			: 0) as Ratio,
		positionRatio: (cur.high - cur.low > 0
			? (cur.close - cur.open) / (cur.high - cur.low)
			: 0) as Ratio,
		rangeRatio: (cur.close > 0 ? (cur.high - cur.low) / cur.close : 0) as Ratio,
		open: norm.open.normalize(cur.open) as Price,
		high: norm.high.normalize(cur.high) as Price,
		low: norm.low.normalize(cur.low) as Price,
		volumeRatio: (volStd > 1e-10 ? cur.volume / volStd : 0) as Ratio,
	};
	// The window of a fresh vector is zeros: a short history stays zero-padded.
	features
		.slidingWindow()
		.set(
			candles
				.slice(Math.max(0, idx - FEATURE_LOOKBACK), idx)
				.map((candle) => norm.close.normalize(candle.close))
		);
	features.bias = 1.0;
	return features;
}

export const createCandleNorms = (): CandleNormalizers =>
	Object.fromEntries(
		NORMALIZED_FIELDS.map((field) => [field, new NormalizationStats()])
	) as CandleNormalizers;

const STATS = z.object({ count: z.number(), mean: z.number(), m2: z.number() });
const SAVED_NORMS = z.object({
	close: STATS,
	volume: STATS,
	open: STATS,
	high: STATS,
	low: STATS,
});

/**
 * The statistics a decision continues: the manifest `normalization.candle`,
 * those of the training window at publication, so a short decision window
 * normalises as the training did (issue #5097). Fresh when the manifest has
 * none: the window's own statistics, as before.
 */
export function savedCandleNorms(
	normalization?: Record<string, unknown>
): CandleNormalizers {
	const saved = SAVED_NORMS.safeParse(normalization?.candle).data;
	return saved
		? (Object.fromEntries(
				NORMALIZED_FIELDS.map((field) => [
					field,
					NormalizationStats.fromJSON(saved[field]),
				])
			) as CandleNormalizers)
		: createCandleNorms();
}

export function updateCandleNorms(
	norm: CandleNormalizers,
	candle: CandleData
): void {
	for (const field of NORMALIZED_FIELDS) {
		norm[field].update(candle[field]);
	}
}

/**
 * One step per candle after the first, each normalised with the statistics of
 * the candles known at its close, oldest first (ADR-0030): statistics of the
 * whole window would leak the future. The window is the only input, so the
 * trainer and a replay build the same steps (ADR-0078, ADR-0079). Bars before
 * `from` feed the statistics but get no step. `norms` (updated in place) are
 * the statistics before the first candle: those of the training window for a
 * decision ({@link savedCandleNorms}).
 */
export function candleSteps(
	candles: CandleData[],
	from = Number.NEGATIVE_INFINITY,
	norms = createCandleNorms()
): CandleStep[] {
	const norm = { candle: norms };
	const state = { candles, norm };
	const steps: CandleStep[] = [];
	candles.forEach((candle, idx) => {
		updateCandleNorms(norm.candle, candle);
		if (idx > 0 && candle.timestamp >= from) {
			steps.push({
				price: candle.close,
				fillPrice: candles[idx + 1]?.open,
				features: buildFeatures({ state, idx }),
				timestamp: candle.timestamp,
				volume: candle.volume,
			});
		}
	});
	return steps;
}
