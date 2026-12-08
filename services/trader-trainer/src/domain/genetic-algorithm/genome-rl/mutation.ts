import { sampleGaussian } from "@trading-model/model-runtime/noise";
import { NumericRange } from "@trading-model/primitives/numeric-range";
import type {
	Percentage,
	PositiveInt,
	Probability,
} from "@trading-model/primitives/primitives";
import { clamp } from "../utils";
import { mutateDecision } from "./decision";
import { MaxBatchSize, MaxBufferSize, type RLGenome } from "./types";

/**
 * Chance that a mutation flips a boolean gene: without it the switches keep
 * their default forever (crossover only swaps values the parents share).
 */
const BooleanFlipRate = 0.05;

function _maybeFlip(value: boolean, rng: () => number): boolean {
	return rng() < BooleanFlipRate ? !value : value;
}

/**
 * Mutates a discrete step parameter (e.g. nStepReturn, frameSkip).
 * First rng draw gates the mutation (< 0.1), second picks direction (< 0.5 => +1).
 */
export function mutateDiscreteStepParam(
	value: number,
	rng: () => number
): number {
	return Math.max(
		1,
		Math.round(value + (rng() < 0.1 ? (rng() < 0.5 ? 1 : -1) : 0))
	);
}

/** The property order below is the PRNG draw order: never reorder it. */
export function mutateRL(ctx: { rl: RLGenome; rng: () => number }): RLGenome {
	const { rl, rng } = ctx;
	const { rewardShaping, horizon, discretePolicy, replayBuffer } = rl;
	const perturb = (value: number, scale: number) =>
		value + sampleGaussian(rng, scale);
	const bounded = (value: number, scale: number, lo: number, hi: number) =>
		clamp(perturb(value, scale), lo, hi) as Probability;

	return {
		gamma: bounded(rl.gamma, 0.01, 0.8, 0.9999),
		learningRate: clamp(
			rl.learningRate * Math.exp(sampleGaussian(rng, 0.3)),
			1e-6,
			1e-1
		) as Percentage,
		rewardShaping: {
			...rewardShaping,
			clipBounds: (() => {
				const lo = perturb(rewardShaping.clipBounds.lo, 0.1);
				const hi = perturb(rewardShaping.clipBounds.hi, 0.1);
				return new NumericRange(
					Math.min(lo, hi - 1e-6),
					Math.max(hi, lo + 1e-6)
				);
			})(),
			scaleFactor: Math.max(
				0.01,
				perturb(rewardShaping.scaleFactor, 0.1)
			) as Percentage,
			clip: _maybeFlip(rewardShaping.clip, rng),
			scale: _maybeFlip(rewardShaping.scale, rng),
			normalize: _maybeFlip(rewardShaping.normalize, rng),
			sparse: _maybeFlip(rewardShaping.sparse, rng),
		},
		horizon: {
			maxEpisodeLength: Math.max(
				10,
				Math.round(perturb(horizon.maxEpisodeLength, 20))
			) as PositiveInt,
			nStepReturn: mutateDiscreteStepParam(
				horizon.nStepReturn,
				rng
			) as PositiveInt,
			frameSkip: mutateDiscreteStepParam(horizon.frameSkip, rng) as PositiveInt,
			...(horizon.decision && {
				decision: mutateDecision(horizon.decision, rng),
			}),
		},
		discretePolicy: {
			...discretePolicy,
			epsilonStart: bounded(discretePolicy.epsilonStart, 0.05, 0.1, 1.0),
			epsilonMin: bounded(discretePolicy.epsilonMin, 0.01, 0.001, 0.2),
			epsilonDecay: bounded(discretePolicy.epsilonDecay, 0.002, 0.9, 0.9999),
		},
		replayBuffer: {
			...replayBuffer,
			bufferSize: clamp(
				Math.round(replayBuffer.bufferSize * (0.8 + rng() * 0.4)),
				500,
				MaxBufferSize
			) as PositiveInt,
			alphaPER: bounded(replayBuffer.alphaPER, 0.05, 0, 1),
			betaPER: bounded(replayBuffer.betaPER, 0.05, 0, 1),
			prioritized: _maybeFlip(replayBuffer.prioritized, rng),
			betaAnneal: _maybeFlip(replayBuffer.betaAnneal, rng),
			batchSize: Math.round(
				clamp(
					replayBuffer.batchSize * Math.exp(sampleGaussian(rng, 0.3)),
					1,
					MaxBatchSize
				)
			) as PositiveInt,
		},
	};
}
