import type { MutationGenome } from "../genome-mutation";

/** Picks a key from one parent: one `rng` draw per call. */
function _coin<TSection>(left: TSection, right: TSection, rng: () => number) {
	return <TKey extends keyof TSection>(key: TKey): TSection[TKey] =>
		rng() < 0.5 ? left[key] : right[key];
}

export function crossoverMutation(
	left: MutationGenome,
	right: MutationGenome,
	rng: () => number
): MutationGenome {
	const rates = _coin(left.rates, right.rates, rng);
	const structural = _coin(left.structural, right.structural, rng);
	// Keys are listed: the draw order must not follow the parents' key order.
	return {
		rates: { rate: rates("rate"), sigma: rates("sigma") },
		structural: {
			addNeuronRate: structural("addNeuronRate"),
			removeNeuronRate: structural("removeNeuronRate"),
			addLayerRate: structural("addLayerRate"),
			removeLayerRate: structural("removeLayerRate"),
		},
	};
}
