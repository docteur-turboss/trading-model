import { NumericRange } from "@trading-model/primitives/numeric-range";
import type { PositiveInt } from "@trading-model/primitives/primitives";
import { crossoverDecision } from "./decision";
import { MaxBufferSize, type RLGenome } from "./types";

/** The property order below is the PRNG draw order: never reorder it. */
export function crossoverRL(ctx: {
	left: RLGenome;
	right: RLGenome;
	rng: () => number;
}): RLGenome {
	const { left, right, rng } = ctx;
	// Uniform crossover: each gene comes from either parent with probability 0.5.
	const either = <TGene>(geneA: TGene, geneB: TGene): TGene =>
		rng() < 0.5 ? geneA : geneB;
	const int = (geneA: number, geneB: number) =>
		Math.round(either(geneA, geneB)) as PositiveInt;
	const { rewardShaping: shapeA, horizon: horizonA } = left;
	const { rewardShaping: shapeB, horizon: horizonB } = right;
	const { discretePolicy: policyA, replayBuffer: bufferA } = left;
	const { discretePolicy: policyB, replayBuffer: bufferB } = right;

	return {
		gamma: either(left.gamma, right.gamma),
		learningRate: either(left.learningRate, right.learningRate),
		rewardShaping: {
			clip: either(shapeA.clip, shapeB.clip),
			clipBounds: (() => {
				const lo = either(shapeA.clipBounds.lo, shapeB.clipBounds.lo);
				const hi = either(shapeA.clipBounds.hi, shapeB.clipBounds.hi);
				return new NumericRange(
					Math.min(lo, hi - 1e-6),
					Math.max(hi, lo + 1e-6)
				);
			})(),
			scale: either(shapeA.scale, shapeB.scale),
			scaleFactor: either(shapeA.scaleFactor, shapeB.scaleFactor),
			normalize: either(shapeA.normalize, shapeB.normalize),
			sparse: either(shapeA.sparse, shapeB.sparse),
		},
		horizon: {
			maxEpisodeLength: int(
				horizonA.maxEpisodeLength,
				horizonB.maxEpisodeLength
			),
			nStepReturn: int(horizonA.nStepReturn, horizonB.nStepReturn),
			frameSkip: int(horizonA.frameSkip, horizonB.frameSkip),
			...(horizonA.decision &&
				horizonB.decision && {
					decision: crossoverDecision(
						horizonA.decision,
						horizonB.decision,
						either
					),
				}),
		},
		discretePolicy: {
			epsilonStart: either(policyA.epsilonStart, policyB.epsilonStart),
			epsilonMin: either(policyA.epsilonMin, policyB.epsilonMin),
			epsilonDecay: either(policyA.epsilonDecay, policyB.epsilonDecay),
		},
		replayBuffer: {
			bufferSize: Math.min(
				MaxBufferSize,
				int(bufferA.bufferSize, bufferB.bufferSize)
			) as PositiveInt,
			prioritized: either(bufferA.prioritized, bufferB.prioritized),
			alphaPER: either(bufferA.alphaPER, bufferB.alphaPER),
			betaPER: either(bufferA.betaPER, bufferB.betaPER),
			betaAnneal: either(bufferA.betaAnneal, bufferB.betaAnneal),
			batchSize: int(bufferA.batchSize, bufferB.batchSize),
		},
	};
}
