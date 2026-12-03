import { sampleGaussian } from "@trading-model/model-runtime/noise";
import { NumericRange } from "@trading-model/primitives/numeric-range";
import type {
	Percentage,
	PositiveInt,
	Probability,
} from "@trading-model/primitives/primitives";
import { clamp } from "../utils";
import { mutateDecision } from "./decision";
import {
	MaxBatchSize,
	MaxBufferSize,
	type RLGenome,
	type RLScalars,
} from "./types";

/**
 * Chance that a mutation flips a boolean gene: without it the switches keep
 * their default forever (crossover only swaps values the parents share).
 */
const BooleanFlipRate = 0.05;

function _maybeFlip(value: boolean, rng: () => number): boolean {
	return rng() < BooleanFlipRate ? !value : value;
}

interface MutateRLContext {
	rl: RLGenome;
	rng: () => number;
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

function _perturbFn(
	rng: () => number
): (value: number, scale: number) => number {
	return (value: number, scale: number) => value + sampleGaussian(rng, scale);
}

function _mutateGammaAndLR(rl: RLGenome, rng: () => number): RLScalars {
	const perturb = _perturbFn(rng);

	return {
		gamma: clamp(perturb(rl.gamma, 0.01), 0.8, 0.9999) as Probability,
		learningRate: clamp(
			rl.learningRate * Math.exp(sampleGaussian(rng, 0.3)),
			1e-6,
			1e-1
		) as Percentage,
	};
}

function _mutateRewardShaping(
	rl: RLGenome,
	rng: () => number
): Pick<RLGenome, "rewardShaping"> {
	const perturb = _perturbFn(rng);

	return {
		rewardShaping: {
			...rl.rewardShaping,
			clipBounds: (() => {
				const lo = perturb(rl.rewardShaping.clipBounds.lo, 0.1);
				const hi = perturb(rl.rewardShaping.clipBounds.hi, 0.1);
				return new NumericRange(
					Math.min(lo, hi - 1e-6),
					Math.max(hi, lo + 1e-6)
				);
			})(),
			scaleFactor: Math.max(
				0.01,
				perturb(rl.rewardShaping.scaleFactor, 0.1)
			) as Percentage,
			clip: _maybeFlip(rl.rewardShaping.clip, rng),
			scale: _maybeFlip(rl.rewardShaping.scale, rng),
			normalize: _maybeFlip(rl.rewardShaping.normalize, rng),
			sparse: _maybeFlip(rl.rewardShaping.sparse, rng),
		},
	};
}

function _mutateMaxEpisodeLength(
	horizon: RLGenome["horizon"],
	rng: () => number
): number {
	return Math.max(
		10,
		Math.round(horizon.maxEpisodeLength + sampleGaussian(rng, 20))
	);
}

function _mutateHorizon(
	rl: RLGenome,
	rng: () => number
): Pick<RLGenome, "horizon"> {
	return {
		horizon: {
			maxEpisodeLength: _mutateMaxEpisodeLength(rl.horizon, rng) as PositiveInt,
			nStepReturn: mutateDiscreteStepParam(
				rl.horizon.nStepReturn,
				rng
			) as PositiveInt,
			frameSkip: mutateDiscreteStepParam(
				rl.horizon.frameSkip,
				rng
			) as PositiveInt,
			...(rl.horizon.decision && {
				decision: mutateDecision(rl.horizon.decision, rng),
			}),
		},
	};
}

function _mutateDiscretePolicy(
	rl: RLGenome,
	rng: () => number
): Pick<RLGenome, "discretePolicy"> {
	const perturb = _perturbFn(rng);
	return {
		discretePolicy: {
			...rl.discretePolicy,
			epsilonStart: clamp(
				perturb(rl.discretePolicy.epsilonStart, 0.05),
				0.1,
				1.0
			) as Probability,
			epsilonMin: clamp(
				perturb(rl.discretePolicy.epsilonMin, 0.01),
				0.001,
				0.2
			) as Probability,
			epsilonDecay: clamp(
				perturb(rl.discretePolicy.epsilonDecay, 0.002),
				0.9,
				0.9999
			) as Probability,
		},
	};
}

function _mutateReplayBufferSize(
	bufferSize: number,
	rng: () => number
): number {
	return clamp(
		Math.round(bufferSize * (0.8 + rng() * 0.4)),
		500,
		MaxBufferSize
	);
}

function _mutateReplayBuffer(
	rl: RLGenome,
	rng: () => number
): Pick<RLGenome, "replayBuffer"> {
	const perturb = _perturbFn(rng);
	return {
		replayBuffer: {
			...rl.replayBuffer,
			bufferSize: _mutateReplayBufferSize(
				rl.replayBuffer.bufferSize,
				rng
			) as PositiveInt,
			alphaPER: clamp(
				perturb(rl.replayBuffer.alphaPER, 0.05),
				0,
				1
			) as Probability,
			betaPER: clamp(
				perturb(rl.replayBuffer.betaPER, 0.05),
				0,
				1
			) as Probability,
			prioritized: _maybeFlip(rl.replayBuffer.prioritized, rng),
			betaAnneal: _maybeFlip(rl.replayBuffer.betaAnneal, rng),
			batchSize: Math.round(
				clamp(
					rl.replayBuffer.batchSize * Math.exp(sampleGaussian(rng, 0.3)),
					1,
					MaxBatchSize
				)
			) as PositiveInt,
		},
	};
}

export function mutateRL(ctx: MutateRLContext): RLGenome {
	const { rl, rng } = ctx;
	return {
		..._mutateGammaAndLR(rl, rng),
		..._mutateRewardShaping(rl, rng),
		..._mutateHorizon(rl, rng),
		..._mutateDiscretePolicy(rl, rng),
		..._mutateReplayBuffer(rl, rng),
	};
}
