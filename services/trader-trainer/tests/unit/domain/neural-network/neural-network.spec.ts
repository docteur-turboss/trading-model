import { describe, expect, it } from "@jest/globals";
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
		["a negative layer size", { neuronsByLayer: layers(4, -2, 3) }],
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
		it("should return the context with every layer activation", () => {
			const result = makeNetwork().forward(INPUT);

			expect(result).toHaveProperty("input");
			expect(result).toHaveProperty("layerZValues");
			expect(result.output.length).toBe(3);
			expect(result.layerOutputs.map((o) => o.length)).toEqual([6, 3]);
		});

		it("should throw when input size does not match input dimension", () => {
			expect(() => makeNetwork().forward(new Float32Array(3))).toThrow();
		});

		it("should apply the weights and bias set by setWeights", () => {
			const nn = makeNetwork({
				neuronsByLayer: layers(2, 1),
				activationType: [ActivationType.Relu],
			});
			nn.setWeights(new Float32Array([0.5, 0.3, 0.2]));

			const { output } = nn.forward(new Float32Array([1, 2]));

			expect(output.length).toBe(1);
			expect(output[0]).toBeCloseTo(1.3, 5);
		});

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
		it.each([true, false])(
			"should return a finite loss with useBias %p",
			(useBias) => {
				const nn = makeNetwork({
					useBias,
					learningRate: 0.01 as Percentage,
				});

				const loss = nn.trainFrom(
					nn.forward(INPUT),
					new Float32Array([1, 0, 0])
				);

				expect(Number.isFinite(loss)).toBe(true);
			}
		);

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

		it("setWeights should throw on buffer length mismatch", () => {
			expect(() => makeNetwork().setWeights(new Float32Array(5))).toThrow();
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
