import { makePRNG } from "@trading-model/model-runtime/prng";
import { crossoverGenomes } from "./crossover/genome-crossover";
import {
	crossoverWeights,
	type MutateWeightsContext,
	mutateWeights,
} from "./evolution-engine";
import type { GAControlGenome, LamarckGenome, PopMember } from "./genome";
import { mutateGenome } from "./mutation/mutate";
import { selectParent } from "./selection";
import { type DeepReadonly, deepFreeze, withGenome } from "./shared-types";
import { makeGenomeId } from "./utils";

function eliteCount(ctrl: DeepReadonly<GAControlGenome>): number {
	return Math.max(
		1,
		Math.round(ctrl.population.elitismFraction * ctrl.population.size)
	);
}

export function selectElites(
	ranked: PopMember[],
	newCtrl: DeepReadonly<GAControlGenome>
): DeepReadonly<LamarckGenome>[] {
	const nElite = eliteCount(newCtrl);
	return ranked.slice(0, nElite).map((member) =>
		withGenome(member.genome, {
			gaControl: newCtrl,
		} as Partial<LamarckGenome>)
	);
}

interface ProduceOneOffspringParams {
	ranked: PopMember[];
	newCtrl: DeepReadonly<GAControlGenome>;
	coRng: () => number;
	mutRng: () => number;
	rng: () => number;
	generation: number;
	index: number;
	protectCandleGroup?: boolean;
}

interface CrossoverAndMutateWeightsParams {
	pA: LamarckGenome;
	pB: LamarckGenome;
	child: LamarckGenome;
	newCtrl: DeepReadonly<GAControlGenome>;
	coRng: () => number;
	mutRng: () => number;
}

/** Layer sizes: what the layout of the flat weights depends on. */
function _shape({ network }: LamarckGenome): string {
	return [
		network.inputDim,
		...network.hiddenLayers.map((layer) => layer.neurons),
		network.outputDim,
	].join();
}

/** The child inherits weights only when its layers are those of `pA` (Lamarckian). */
function _crossoverAndMutateWeights(
	params: CrossoverAndMutateWeightsParams
): Float32Array | undefined {
	const { pA, pB, child, newCtrl, coRng, mutRng } = params;
	if (!(pA.trainedWeights && pB.trainedWeights)) {
		return;
	}
	const childWeightsCtx: MutateWeightsContext = {
		weights:
			_shape(pA) === _shape(pB)
				? crossoverWeights(
						pA.trainedWeights as Float32Array,
						pB.trainedWeights as Float32Array,
						coRng
					)
				: (pA.trainedWeights as Float32Array),
		rate: newCtrl.mutationRate ?? 0.1,
		std: newCtrl.mutationStd ?? 0.05,
		rng: mutRng,
	};
	// Mutated even when dropped, so `mutRng` advances the same way.
	const weights = mutateWeights(childWeightsCtx);
	return _shape(child) === _shape(pA) ? weights : undefined;
}

function _buildOffspringGenome(
	childStruct: LamarckGenome,
	newCtrl: DeepReadonly<GAControlGenome>,
	generation: number,
	index: number,
	childWeights: Float32Array | undefined
): DeepReadonly<LamarckGenome> {
	return deepFreeze({
		...childStruct,
		id: makeGenomeId(generation + 1, index),
		generation: generation + 1,
		gaControl: newCtrl,
		trainedWeights: childWeights,
		// Heads are laid out for the same layers as the weights.
		heads: childWeights && childStruct.heads,
	}) as DeepReadonly<LamarckGenome>;
}

function produceOneOffspring(
	params: ProduceOneOffspringParams
): DeepReadonly<LamarckGenome> {
	const { ranked, newCtrl, coRng, mutRng, rng, generation, index } = params;
	const pA = selectParent(ranked, rng);
	const pB = selectParent(ranked, rng);

	const mutated = mutateGenome(crossoverGenomes(pA, pB, coRng), mutRng);
	const childStruct =
		params.protectCandleGroup && mutated.network.inputMask
			? {
					...mutated,
					network: {
						...mutated.network,
						inputMask: [true, ...mutated.network.inputMask.slice(1)],
					},
				}
			: mutated;
	const childWeights = _crossoverAndMutateWeights({
		pA,
		pB,
		child: childStruct,
		newCtrl,
		coRng,
		mutRng,
	});

	return _buildOffspringGenome(
		childStruct,
		newCtrl,
		generation,
		index,
		childWeights
	);
}

export interface OffspringContext {
	ranked: PopMember[];
	newCtrl: DeepReadonly<GAControlGenome>;
	ctrl: DeepReadonly<GAControlGenome>;
	rng: () => number;
	generation: number;
	/** ADR-0082: the candle group (mask index 0) stays active. */
	protectCandleGroup?: boolean;
}

function _computeOffspringCount(
	newCtrl: DeepReadonly<GAControlGenome>
): number {
	const nElite = eliteCount(newCtrl);
	return newCtrl.population.size - nElite;
}

function _makeOffspringRngs(
	ctrl: DeepReadonly<GAControlGenome>,
	generation: number
): { mutRng: () => number; coRng: () => number } {
	return {
		mutRng: makePRNG(ctrl.seeding.mutationSeed + generation + 1000),
		coRng: makePRNG(ctrl.seeding.mutationSeed + generation + 2000),
	};
}

export function createOffspring(
	ctx: OffspringContext
): DeepReadonly<LamarckGenome>[] {
	const { ranked, newCtrl, ctrl, rng, generation } = ctx;
	const nOffspring = _computeOffspringCount(newCtrl);
	const { mutRng, coRng } = _makeOffspringRngs(ctrl, generation);

	const offspring = Array.from({ length: nOffspring }, (_unused, index) =>
		produceOneOffspring({
			ranked,
			newCtrl,
			coRng,
			mutRng,
			rng,
			generation,
			index,
			protectCandleGroup: ctx.protectCandleGroup,
		})
	);
	return offspring;
}
