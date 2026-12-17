import { makePRNG } from "@trading-model/model-runtime/prng";
import { crossoverGenomes } from "./crossover/genome-crossover";
import { crossoverWeights, mutateWeights } from "./evolution-engine";
import type { GAControlGenome, LamarckGenome, PopMember } from "./genome";
import { mutateGenome } from "./mutation/mutate";
import { selectParent } from "./selection";
import { type DeepReadonly, deepFreeze } from "./shared-types";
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
	return ranked.slice(0, nElite).map(
		(member) =>
			deepFreeze({
				...member.genome,
				gaControl: newCtrl,
			}) as DeepReadonly<LamarckGenome>
	);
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
function _childWeights(
	[pA, pB, child]: [LamarckGenome, LamarckGenome, LamarckGenome],
	newCtrl: DeepReadonly<GAControlGenome>,
	coRng: () => number,
	mutRng: () => number
): Float32Array | undefined {
	if (!(pA.trainedWeights && pB.trainedWeights)) {
		return;
	}
	// Mutated even when dropped, so `mutRng` advances the same way.
	const weights = mutateWeights({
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
	});
	return _shape(child) === _shape(pA) ? weights : undefined;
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

export function createOffspring(
	ctx: OffspringContext
): DeepReadonly<LamarckGenome>[] {
	const { ranked, newCtrl, ctrl, rng, generation } = ctx;
	const mutRng = makePRNG(ctrl.seeding.mutationSeed + generation + 1000);
	const coRng = makePRNG(ctrl.seeding.mutationSeed + generation + 2000);
	const length = newCtrl.population.size - eliteCount(newCtrl);

	return Array.from({ length }, (_unused, index) => {
		const pA = selectParent(ranked, rng);
		const pB = selectParent(ranked, rng);
		const mutated = mutateGenome(crossoverGenomes(pA, pB, coRng), mutRng);
		const child =
			ctx.protectCandleGroup && mutated.network.inputMask
				? {
						...mutated,
						network: {
							...mutated.network,
							inputMask: [true, ...mutated.network.inputMask.slice(1)],
						},
					}
				: mutated;
		const weights = _childWeights([pA, pB, child], newCtrl, coRng, mutRng);
		return deepFreeze({
			...child,
			id: makeGenomeId(generation + 1, index),
			generation: generation + 1,
			gaControl: newCtrl,
			trainedWeights: weights,
			// Heads are laid out for the same layers as the weights.
			heads: weights && child.heads,
		}) as DeepReadonly<LamarckGenome>;
	});
}
