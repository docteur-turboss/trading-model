import { sampleGaussian } from "@trading-model/model-runtime/noise";
import { PositiveInt } from "@trading-model/primitives/primitives";
import { clamp } from "../utils";
import type { DecisionGenome } from "./types";

/** Fixed bounds: crossover stays homologous whatever the parents. */
const BOUNDS = {
	priceMove: [0.001, 0.05],
	volumeMultiple: [1, 10],
	minGap: [1, 50],
	topK: [1, 8],
} as const;

/** FEATURE_EXTRA_EVENT_DETECTORS genes: [min, max, mutation std]; the moving averages are whole bars. */
const EXTRA_GENES = {
	bookImbalance: [0.3, 0.95, 0.05],
	tradeMultiple: [2, 20, 0.5],
	maFast: [3, 10, 1],
	maSlow: [11, 50, 2],
} as const;
const EXTRA_KEYS = Object.keys(EXTRA_GENES) as (keyof typeof EXTRA_GENES)[];

/** Above the longest `minGap`; a series needs 2 to 3 times that before its first decision. */
const ANCHOR_BARS = 60;

/** Default `on_event` genes of a new genome. */
export function createDecisionGenome(
	anchored = false,
	extended = false
): DecisionGenome {
	return {
		mode: "on_event",
		priceMove: 0.01,
		volumeMultiple: 3,
		minGap: PositiveInt.of(3),
		...(anchored && { anchorBars: PositiveInt.of(ANCHOR_BARS) }),
		...(extended && {
			bookImbalance: 0.7,
			tradeMultiple: 8,
			maFast: 5,
			maSlow: 20,
		}),
	};
}

function bounded(gene: DecisionGenome): DecisionGenome {
	const extra: Partial<Record<(typeof EXTRA_KEYS)[number], number>> = {};
	for (const key of EXTRA_KEYS) {
		const value = gene[key];
		if (value !== undefined) {
			const [min, max] = EXTRA_GENES[key];
			const inBounds = clamp(value, min, max);
			extra[key] = key.startsWith("ma") ? Math.round(inBounds) : inBounds;
		}
	}
	return {
		...gene,
		...extra,
		priceMove: clamp(gene.priceMove, ...BOUNDS.priceMove),
		volumeMultiple: clamp(gene.volumeMultiple, ...BOUNDS.volumeMultiple),
		minGap: Math.round(clamp(gene.minGap, ...BOUNDS.minGap)) as PositiveInt,
		...(gene.topK !== undefined && {
			topK: Math.round(clamp(gene.topK, ...BOUNDS.topK)) as PositiveInt,
		}),
	};
}

export function crossoverDecision(
	left: DecisionGenome,
	right: DecisionGenome,
	crossoverFn: (valueA: number, valueB: number) => number
): DecisionGenome {
	return bounded({
		...left,
		priceMove: crossoverFn(left.priceMove, right.priceMove),
		volumeMultiple: crossoverFn(left.volumeMultiple, right.volumeMultiple),
		minGap: crossoverFn(left.minGap, right.minGap) as PositiveInt,
		...Object.fromEntries(
			EXTRA_KEYS.flatMap((key) =>
				left[key] !== undefined && right[key] !== undefined
					? [[key, crossoverFn(left[key], right[key])]]
					: []
			)
		),
	});
}

export function mutateDecision(
	gene: DecisionGenome,
	rng: () => number
): DecisionGenome {
	return bounded({
		...gene,
		priceMove: gene.priceMove * Math.exp(sampleGaussian(rng, 0.2)),
		volumeMultiple: gene.volumeMultiple + sampleGaussian(rng, 0.3),
		minGap: (gene.minGap + Math.round(sampleGaussian(rng, 1))) as PositiveInt,
		...Object.fromEntries(
			EXTRA_KEYS.flatMap((key) =>
				gene[key] === undefined
					? []
					: [[key, gene[key] + sampleGaussian(rng, EXTRA_GENES[key][2])]]
			)
		),
		...(gene.topK !== undefined && {
			topK: (gene.topK + Math.round(sampleGaussian(rng, 1))) as PositiveInt,
		}),
	});
}
