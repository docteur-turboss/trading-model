import { describe, expect, it } from "@jest/globals";
import { mseLoss } from "@trading-model/model-runtime/neural-network/backprop-engine";
import {
	ActivationType,
	InitialisationType,
	type NeuralNetworkConfig,
} from "@trading-model/model-runtime/neural-network/type";
import { makePRNG } from "@trading-model/model-runtime/prng";
import type {
	Percentage,
	PositiveInt,
} from "@trading-model/primitives/primitives";
import { NeuralNetwork } from "../../../../src/domain/neural-network/neural-network";
import { makeNnConfig } from "../../../support/nn-config";

const INPUT = new Float32Array([0.5, -0.3, 0.1, 0.8]);

const layers = (...sizes: number[]) => sizes as PositiveInt[];

const makeNetwork = (overrides?: Partial<NeuralNetworkConfig>) =>
	new NeuralNetwork(makeNnConfig(overrides));

describe("NeuralNetwork", () => {
	it.each<[string, Partial<NeuralNetworkConfig>]>([
		["fewer than 2 layers", { neuronsByLayer: layers(4) }],
		["a zero layer size", { neuronsByLayer: layers(4, 0, 3) }],
		[
			"an activation count not matching the layers",
			{
				activationType: [
					ActivationType.Relu,
					ActivationType.Tanh,
					ActivationType.Sigmoid,
				],
			},
		],
	])("should throw on %s", (_name, overrides) => {
		expect(() => makeNetwork(overrides)).toThrow();
	});

	it("should use default values when optional fields are omitted", () => {
		const nn = new NeuralNetwork({ neuronsByLayer: layers(3, 2) });

		expect(nn.parameterCount()).toBe(8);
	});

	describe("forward", () => {
		it("should reuse the buffers of its scratch slot only", () => {
			const nn = makeNetwork();
			const kept = nn.forward(INPUT).output;
			const first = nn.forward(INPUT, 0).output;

			expect(nn.forward(INPUT, 0).output).toBe(first);
			expect(nn.forward(INPUT, 1).output).not.toBe(first);
			expect(nn.forward(INPUT).output).not.toBe(first);
			expect(nn.forward(INPUT).output).not.toBe(kept);
			expect(first).toEqual(kept);
		});
	});

	describe("train", () => {
		it("should lower the MSE on the target", () => {
			const nn = makeNetwork({ learningRate: 0.01 as Percentage });
			const target = new Float32Array([1, 0, 0]);
			const before = mseLoss(nn.forward(INPUT).output, target);

			nn.trainFrom(nn.forward(INPUT), target);

			expect(mseLoss(nn.forward(INPUT).output, target)).toBeLessThan(before);
		});

		it("should throw when target size mismatches", () => {
			const nn = makeNetwork();

			expect(() =>
				nn.trainFrom(nn.forward(INPUT), new Float32Array([1, 0]))
			).toThrow();
		});
	});

	describe("getWeights / setWeights", () => {
		it("should round-trip a buffer of parameterCount length", () => {
			const nn = makeNetwork();
			const original = nn.getWeights();

			nn.setWeights(new Float32Array(original));

			expect(original).toBeInstanceOf(Float32Array);
			expect(original.length).toBe(nn.parameterCount());
			expect(nn.getWeights()).toEqual(original);
		});
	});

	describe("seeded rng", () => {
		const seeded = (seed: number) =>
			makeNetwork({
				initialisationType: InitialisationType.Xavier,
				biasInitialisationType: InitialisationType.Random,
				rng: makePRNG(seed),
			}).getWeights();

		it("should initialise identical weights for the same seed only", () => {
			expect(seeded(7)).toEqual(seeded(7));
			expect(seeded(7)).not.toEqual(seeded(8));
		});
	});
});
