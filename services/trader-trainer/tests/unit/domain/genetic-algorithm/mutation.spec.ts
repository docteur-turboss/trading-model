import { describe, expect, test } from "@jest/globals";
import type { Percentage } from "@trading-model/primitives/primitives";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import type { MutationGenome } from "../../../../src/domain/genetic-algorithm/genome";
import { mutateDiscreteStepParam } from "../../../../src/domain/genetic-algorithm/genome-rl/mutation";
import { mutateGenome } from "../../../../src/domain/genetic-algorithm/mutation/mutate";

/** Deterministic RNG that consumes a fixed value sequence, then uses 0.5. */
function rngSequence(...values: number[]): () => number {
	let index = 0;
	return () => (index < values.length ? values[index++]! : 0.5);
}

describe("Mutation - mutateGenome", () => {
	const mutateStructural = (
		gene: keyof MutationGenome["structural"]
	): [number[], number[]] => {
		const genome = createDefaultGenome("test");
		genome.mutation.structural[gene] = 0.9 as Percentage;
		const neurons = (g: typeof genome) =>
			g.network.hiddenLayers.map((l) => Number(l.neurons));
		const before = neurons(genome);
		return [before, neurons(mutateGenome(genome, () => 0.1))];
	};

	test.each(["addNeuronRate", "removeNeuronRate"] as const)(
		"should trigger %s structural mutation",
		(gene) => {
			const [before, after] = mutateStructural(gene);
			expect(before.some((n, i) => after[i] !== n)).toBe(true);
		}
	);

	test("should trigger addLayerRate and removeLayerRate structural mutations", () => {
		const [before, added] = mutateStructural("addLayerRate");
		expect(added.length).toBeGreaterThanOrEqual(before.length);
		expect(mutateStructural("removeLayerRate")[1].length).toBeGreaterThan(0);
	});

	test.each([
		["adds one when both rng gates pass", [0.05, 0.05], 11],
		["subtracts one when the direction gate fails", [0.05, 0.6], 9],
		["keeps the value when the outer gate fails", [0.5], 10],
	])("discrete step param: %s", (_label, draws, expected) => {
		expect(mutateDiscreteStepParam(10, rngSequence(...draws))).toBe(expected);
	});
});
