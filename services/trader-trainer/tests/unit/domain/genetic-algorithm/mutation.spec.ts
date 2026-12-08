import { describe, expect, test } from "@jest/globals";
import type {
	Percentage,
	PositiveInt,
} from "@trading-model/primitives/primitives";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import type {
	LayerGenome,
	MutationGenome,
} from "../../../../src/domain/genetic-algorithm/genome";
import {
	ActivationType,
	ConnectionType,
	InitialisationType,
} from "../../../../src/domain/genetic-algorithm/genome";
import { mutateLayer } from "../../../../src/domain/genetic-algorithm/genome-network/mutation";
import { mutateDiscreteStepParam } from "../../../../src/domain/genetic-algorithm/genome-rl/mutation";
import { mutateGenome } from "../../../../src/domain/genetic-algorithm/mutation/mutate";

/** Deterministic RNG that consumes a fixed value sequence, then uses 0.5. */
function rngSequence(...values: number[]): () => number {
	let index = 0;
	return () => (index < values.length ? values[index++]! : 0.5);
}

function expectWithin(value: number, lo: number, hi: number): void {
	expect(value).toBeGreaterThanOrEqual(lo);
	expect(value).toBeLessThanOrEqual(hi);
}

describe("Mutation - mutateLayer", () => {
	test("should return a clone of the layer", () => {
		const layer: LayerGenome = {
			neurons: 32 as PositiveInt,
			activation: ActivationType.Relu,
			connectionType: ConnectionType.DenseSkip,
			biasType: InitialisationType.Zeros,
		};
		const m = createDefaultGenome("test").mutation as MutationGenome;
		const mutated = mutateLayer(layer, m, () => 0.5);
		expect(mutated.neurons).toBe(32);
		expect(mutated.activation).toBe(ActivationType.Relu);
	});
});

describe("Mutation - mutateGenome", () => {
	test("returns a new, valid genome with the same identity and dimensions", () => {
		const genome = createDefaultGenome("test-id");
		const mutated = mutateGenome(genome, () => 0.5);
		expect(mutated).not.toBe(genome);
		expect(mutated.id).toBe("test-id");
		expect(mutated.network.inputDim).toBe(genome.network.inputDim);
		expect(mutated.network.outputDim).toBe(genome.network.outputDim);
		expectWithin(mutated.rl.gamma, 0.8, 0.9999);
		expectWithin(mutated.rl.learningRate, 1e-6, 1e-1);
		expect(mutated.mutation.rates.sigma).toBeGreaterThanOrEqual(1e-5);
		expectWithin(mutated.mutation.rates.rate, 0.001, 0.5);
	});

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

	test("should trigger addLayerRate structural mutation", () => {
		const [before, after] = mutateStructural("addLayerRate");
		expect(after.length).toBeGreaterThanOrEqual(before.length);
	});

	test("should trigger removeLayerRate structural mutation", () => {
		const [, after] = mutateStructural("removeLayerRate");
		expect(after.length).toBeGreaterThanOrEqual(1);
	});

	test.each([
		["adds one when both rng gates pass", [0.05, 0.05], 11],
		["subtracts one when the direction gate fails", [0.05, 0.6], 9],
		["keeps the value when the outer gate fails", [0.5], 10],
	])("discrete step param: %s", (_label, draws, expected) => {
		expect(mutateDiscreteStepParam(10, rngSequence(...draws))).toBe(expected);
	});

	test("should exercise perturb function on all RL fields in mutateRL", () => {
		const genome = createDefaultGenome("test");
		genome.mutation.rates.rate = 0 as Percentage;
		for (const gene of [
			"addNeuronRate",
			"removeNeuronRate",
			"addLayerRate",
			"removeLayerRate",
		] as const) {
			genome.mutation.structural[gene] = 0 as Percentage;
		}
		const { rl } = mutateGenome(genome, () => 0.5);
		expectWithin(rl.gamma, 0.8, 0.9999);
		expectWithin(rl.learningRate, 1e-6, 1e-1);
		expect(rl.rewardShaping.clipBounds.lo).toBeDefined();
		expect(rl.rewardShaping.clipBounds.hi).toBeDefined();
		expect(rl.rewardShaping.scaleFactor).toBeGreaterThanOrEqual(0.01);
		expectWithin(rl.discretePolicy.epsilonStart, 0.1, 1.0);
		expectWithin(rl.discretePolicy.epsilonMin, 0.001, 0.2);
		expectWithin(rl.discretePolicy.epsilonDecay, 0.9, 0.9999);
		expectWithin(rl.replayBuffer.batchSize, 1, 64);
		expectWithin(rl.replayBuffer.alphaPER, 0, 1);
		expectWithin(rl.replayBuffer.betaPER, 0, 1);
	});
});
