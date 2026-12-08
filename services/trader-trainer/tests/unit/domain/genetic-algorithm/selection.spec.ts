import { describe, expect, test } from "@jest/globals";
import type {
	Fitness,
	PositiveInt,
} from "@trading-model/primitives/primitives";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import type { PopMember } from "../../../../src/domain/genetic-algorithm/genome";
import { selectParent } from "../../../../src/domain/genetic-algorithm/selection";
import { makeMinimalFitnessMeta } from "../../../fixtures/genome.fixture";

function makePopulation(fitnesses = [0.1, 0.5, 0.8, 0.3, 0.6]): PopMember[] {
	return fitnesses.map((fitness, i) => ({
		genome: createDefaultGenome(`g${i}`, 1 as PositiveInt),
		fitness: fitness as Fitness,
		fitnessMeta: makeMinimalFitnessMeta(),
	}));
}

function makeAlternating(...values: number[]): () => number {
	let i = 0;
	return () => values[i++ % values.length];
}

describe("Selection - selectParent", () => {
	test("tournament selection with k=1 should return random parent", () => {
		const pop = makePopulation();
		expect(selectParent(pop, () => 0.0, 1)).toBe(pop[0].genome);
	});

	test("tournament selection should pick challenger with higher fitness", () => {
		const pop = makePopulation();
		// draws indices 0, 2, 4: fitness 0.1, 0.8, 0.6
		const parent = selectParent(pop, makeAlternating(0.01, 0.4, 0.8), 3);
		expect(parent).toBe(pop[2].genome);
	});

	test("should handle population with all zero fitness", () => {
		const pop = makePopulation([0, 0, 0, 0, 0]);
		// a tie never replaces the first draw (index 2)
		expect(selectParent(pop, () => 0.5)).toBe(pop[2].genome);
	});
});
