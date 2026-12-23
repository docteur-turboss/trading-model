import { DAY_MS } from "@trading-model/primitives/time";
import { EpisodeScores } from "./episode-scores";

/** The two fields of a bar the replay metrics read. */
interface TimedPriceStep {
	price: number | string;
	timestamp?: number;
}

// 365.25-day year: annualisation.
const MS_PER_YEAR = 365.25 * DAY_MS;

/**
 * Bars per year of the evaluated market data, from the median spacing of the
 * validation timestamps; undefined without at least two timestamped bars.
 */
export function barsPerYear(
	steps: readonly TimedPriceStep[]
): number | undefined {
	const gaps: number[] = [];
	for (let idx = 1; idx < steps.length; idx++) {
		const prev = steps[idx - 1].timestamp;
		const curr = steps[idx].timestamp;
		if (prev !== undefined && curr !== undefined && curr > prev) {
			gaps.push(curr - prev);
		}
	}
	if (gaps.length === 0) {
		return;
	}
	gaps.sort((left, right) => left - right);
	const median = gaps[Math.floor(gaps.length / 2)];
	// Daily bars skip weekends and holidays: the mean gap counts the bars a year really has.
	const gap =
		median >= DAY_MS
			? gaps.reduce((sum, value) => sum + value, 0) / gaps.length
			: median;
	return MS_PER_YEAR / gap;
}

/**
 * Annualised Sharpe of holding one unit over the bars of every segment: the
 * baseline of the published agent Sharpe, on the same bars and annualised the
 * same way.
 */
export function buyAndHoldSharpe(
	segments: readonly (readonly TimedPriceStep[])[]
): number {
	const curve = segments.flatMap((steps) =>
		steps
			.slice(1)
			.map((step, idx) => Number(step.price) - Number(steps[idx].price))
	);
	const perYear = barsPerYear(segments.flat());
	return new EpisodeScores(curve).sharpe() * Math.sqrt(perYear ?? 1);
}

/** ADR-0030 ratios of one segment, annualised, next to buy and hold on its bars (ADR-0069). */
export interface SegmentRatios {
	sharpe: number;
	sortino: number;
	calmar: number;
	buyAndHoldSharpe: number;
}

/**
 * Bound of the published annualised Calmar: without drawdown the per-bar ratio
 * is 10 (EpisodeScores floor), millions once annualised on one-minute bars.
 */
const MAX_ANNUALISED_CALMAR = 100;

/** Ratios of the bar-by-bar PnL `curve` of `steps`, with `perYear` bars a year. */
export function segmentRatios(
	curve: EpisodeScores,
	perYear: number,
	steps: readonly TimedPriceStep[]
): SegmentRatios {
	return {
		sharpe: curve.sharpe() * Math.sqrt(perYear),
		sortino: curve.sortino() * Math.sqrt(perYear),
		calmar: Math.max(
			-MAX_ANNUALISED_CALMAR,
			Math.min(MAX_ANNUALISED_CALMAR, curve.calmar() * perYear)
		),
		buyAndHoldSharpe: buyAndHoldSharpe([steps]),
	};
}
