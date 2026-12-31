import {
	type SegmentRatios,
	segmentRatios,
} from "@trading-model/model-runtime/replay-metrics";
import type { GenomeFitnessMeta, MarketStep } from "./genetic-algorithm/genome";
import { SIMULATOR_PARAMS } from "./genetic-algorithm/rl-backend";

/**
 * ADR-0030 thresholds one test segment can be held to (ADR-0069); the
 * t-statistic and the stability need several segments and seeds (MT4 only).
 */
export const ADMISSION_THRESHOLDS = {
	minSharpe: 1.0,
	minSortino: 1.5,
	/** Annualised return / max drawdown. */
	minCalmar: 2.0,
	/** Largest fall of the test PnL, as a fraction of the initial cash (ADR-0097). */
	maxDrawdown: 0.05,
} as const;

/**
 * Fewest test bars a verdict needs: one day of one-minute bars, or a year of
 * bars when that is fewer (daily bars: about 252). Below it the annualised
 * ratios (x sqrt(barsPerYear), x barsPerYear) mean nothing (ADR-0069).
 */
export const MIN_ADMISSION_TEST_BARS = 1440;

/** Fewest days of bars the test segment must cover, whatever the bar interval (ADR-0069). */
export const MIN_ADMISSION_TEST_DAYS = 30;

/**
 * Sharpe bar raised for the `attempt`-th try on the same test segment
 * (selection bias, ADR-0030): the expected best of N noise Sharpes,
 * `sqrt(2 ln N)` standard errors, one of them being `sqrt(barsPerYear / bars)`
 * once annualised. Zero on the first try.
 */
export function attemptSharpePenalty(
	attempt: number,
	bars: number,
	barsPerYear: number
): number {
	return (
		Math.sqrt(2 * Math.log(Math.max(attempt, 1))) *
		Math.sqrt(barsPerYear / bars)
	);
}

/** Verdict written in the manifest; `admissible` only makes a model eligible. */
export interface ModelAdmission {
	admissible: boolean;
	evaluatedOn: "test";
	/** Annualised ratios of the model and Sharpe of buy and hold on the same bars. */
	criteria: SegmentRatios;
	/** `minSharpe` is the effective one: base + `attemptSharpePenalty`. */
	thresholds: Record<keyof typeof ADMISSION_THRESHOLDS, number>;
	/** Criteria missed (`failedCriteria`, plus `trades` without a trade and `attempt` for an unknown rank); empty when admissible. */
	failed: string[];
	/** Rank of this verdict among the symbol's published models (1 = first); absent in older manifests. */
	attempt?: number;
}

/**
 * Checks the ADR-0030 criteria on the test segment metrics of the published
 * genome. Undefined unless they were measured on the test segment: metrics of
 * the validation the selection read are biased upward (ADR-0068), and
 * undefined under `MIN_ADMISSION_TEST_BARS` test bars (or `barsPerYear` if fewer)
 * and under `MIN_ADMISSION_TEST_DAYS` days of bars. Without bar
 * timestamps (`barsPerYear` unknown) the ratios stay per bar. The Sharpe bar rises with `attempt`
 * (`attemptSharpePenalty`): an unknown rank (`undefined`, store unreadable) is
 * never admissible, rather than a zero penalty. A model that
 * never traded (`trades` 0) is never admissible.
 */
export function assessAdmission(
	meta: GenomeFitnessMeta | undefined,
	market: readonly MarketStep[],
	attempt: number | undefined
): ModelAdmission | undefined {
	const curve = meta?.pnlCurve;
	const test = meta?.benchmark ?? market;
	if (
		meta?.evaluatedOn !== "test" ||
		!curve ||
		test.length <
			Math.max(
				Math.min(
					MIN_ADMISSION_TEST_BARS,
					meta.barsPerYear ?? MIN_ADMISSION_TEST_BARS
				),
				Math.ceil((MIN_ADMISSION_TEST_DAYS * (meta.barsPerYear ?? 0)) / 365)
			)
	) {
		return undefined;
	}
	const barsPerYear = meta.barsPerYear ?? 1;
	const criteria = segmentRatios(curve, barsPerYear, test);
	const minSharpe =
		ADMISSION_THRESHOLDS.minSharpe +
		attemptSharpePenalty(attempt ?? 1, test.length, barsPerYear);
	const failed = [
		...failedCriteria(
			criteria,
			curve.maxDrawdown() / SIMULATOR_PARAMS.initialCash,
			minSharpe
		),
		...(meta.trades ? [] : ["trades"]),
		...(attempt === undefined ? ["attempt"] : []),
	];
	return {
		admissible: failed.length === 0,
		evaluatedOn: "test",
		criteria,
		failed,
		thresholds: { ...ADMISSION_THRESHOLDS, minSharpe },
		...(attempt !== undefined && { attempt }),
	};
}

/** Names of the ADR-0030 thresholds the test-segment ratios miss; `drawdown` is a fraction of the initial cash. */
export function failedCriteria(
	criteria: SegmentRatios,
	drawdown: number,
	minSharpe: number = ADMISSION_THRESHOLDS.minSharpe
): string[] {
	const checks = {
		sharpe: criteria.sharpe >= minSharpe,
		sortino: criteria.sortino >= ADMISSION_THRESHOLDS.minSortino,
		calmar: criteria.calmar >= ADMISSION_THRESHOLDS.minCalmar,
		drawdown: drawdown <= ADMISSION_THRESHOLDS.maxDrawdown,
		buyAndHold: criteria.sharpe > criteria.buyAndHoldSharpe,
	};
	return Object.entries(checks)
		.filter(([, ok]) => !ok)
		.map(([name]) => name);
}

/** ADR-0030 thresholds on test-segment ratios; `drawdown` is a fraction of the initial cash. */
export function meetsThresholds(
	criteria: SegmentRatios,
	drawdown: number,
	minSharpe: number = ADMISSION_THRESHOLDS.minSharpe
): boolean {
	return failedCriteria(criteria, drawdown, minSharpe).length === 0;
}
