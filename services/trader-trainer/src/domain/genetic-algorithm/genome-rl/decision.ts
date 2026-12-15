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

/** Above the longest `minGap`; a series needs 2 to 3 times that before its first decision. */
const ANCHOR_BARS = 60;

/** Default `on_event` genes of a new genome. */
export function createDecisionGenome(anchored = false): DecisionGenome {
	return {
		mode: "on_event",
		priceMove: 0.01,
		volumeMultiple: 3,
		minGap: PositiveInt.of(3),
		...(anchored && { anchorBars: PositiveInt.of(ANCHOR_BARS) }),
	};
}

function bounded(gene: DecisionGenome): DecisionGenome {
	return {
		...gene,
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
		...(gene.topK !== undefined && {
			topK: (gene.topK + Math.round(sampleGaussian(rng, 1))) as PositiveInt,
		}),
	});
}
