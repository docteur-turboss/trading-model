import { beforeEach, describe, expect, it } from "@jest/globals";
import type { NeuralNetworkConfig } from "@trading-model/model-runtime/neural-network/type";
import {
	ActivationType,
	ConnectionType,
	InitialisationType,
	NormalisationType,
} from "@trading-model/model-runtime/neural-network/type";
import { makePRNG } from "@trading-model/model-runtime/prng";
import type {
	Percentage,
	PositiveInt,
} from "@trading-model/primitives/primitives";
import { NeuralNetwork } from "../../../../src/domain/neural-network/neural-network";

function makeConfig(
	overrides?: Partial<NeuralNetworkConfig>
): NeuralNetworkConfig {
	return {
		neuronsByLayer: [4 as PositiveInt, 6 as PositiveInt, 3 as PositiveInt],
		activationType: [ActivationType.Relu, ActivationType.Sigmoid],
		initialisationType: InitialisationType.Zeros,
		normalisationType: NormalisationType.None,
		connectionType: ConnectionType.FullyConnected,
		...overrides,
	};
}

describe("NeuralNetwork", () => {
	describe("constructor", () => {
		it("should create a network with valid config", () => {
			const nn = new NeuralNetwork(makeConfig());

			expect(nn.parameterCount()).toBeGreaterThan(0);
		});

		it("should throw when fewer than 2 layers are provided", () => {
			expect(
				() =>
					new NeuralNetwork(makeConfig({ neuronsByLayer: [4 as PositiveInt] }))
			).toThrow();
		});

		it("should throw when a layer size is zero", () => {
			expect(
				() =>
					new NeuralNetwork(
						makeConfig({
							neuronsByLayer: [
								4 as PositiveInt,
								0 as PositiveInt,
								3 as PositiveInt,
							],
						})
					)
			).toThrow();
		});

		it("should throw when a layer size is negative", () => {
			expect(
				() =>
					new NeuralNetwork(
						makeConfig({
							neuronsByLayer: [
								4 as PositiveInt,
								-2 as PositiveInt,
								3 as PositiveInt,
							],
						})
					)
			).toThrow();
		});

		it("should throw when activationType length does not match layer count", () => {
			expect(
				() =>
					new NeuralNetwork(
						makeConfig({
							activationType: [
								ActivationType.Relu,
								ActivationType.Tanh,
								ActivationType.Sigmoid,
							],
						})
					)
			).toThrow();
		});

		it("should use default values when optional fields are omitted", () => {
			const nn = new NeuralNetwork({
				neuronsByLayer: [3 as PositiveInt, 2 as PositiveInt],
			});

			expect(nn.parameterCount()).toBe(8);
		});
	});

	describe("forward", () => {
		let nn: NeuralNetwork;

		beforeEach(() => {
			nn = new NeuralNetwork(makeConfig());
		});

		it("should return output matching the output layer dimension", () => {
			const input = new Float32Array([0.5, -0.3, 0.1, 0.8]);
			const result = nn.forward(input);

			expect(result.output.length).toBe(3);
		});

		it("should throw when input size does not match input dimension", () => {
			const input = new Float32Array([1, 2, 3]);
			expect(() => nn.forward(input)).toThrow();
		});

		it("should return a ForwardContext with output field", () => {
			const input = new Float32Array([0.5, -0.3, 0.1, 0.8]);
			const result = nn.forward(input);

			expect(result).toHaveProperty("input");
			expect(result).toHaveProperty("output");
			expect(result).toHaveProperty("layerZValues");
			expect(result).toHaveProperty("layerOutputs");
		});

		it("should include all intermediate layer activations", () => {
			const input = new Float32Array([0.5, -0.3, 0.1, 0.8]);
			const result = nn.forward(input);

			expect(result.layerOutputs.length).toBe(2);
			expect(result.layerOutputs[0].length).toBe(6);
			expect(result.layerOutputs[1].length).toBe(3);
		});
	});

	describe("forward with a scratch slot", () => {
		it("should reuse the buffers of its slot only", () => {
			const nn = new NeuralNetwork(makeConfig());
			const input = new Float32Array([0.5, -0.3, 0.1, 0.8]);
			const kept = nn.forward(input).output;
			const first = nn.forward(input, 0).output;

			expect(nn.forward(input, 0).output).toBe(first);
			expect(nn.forward(input, 1).output).not.toBe(first);
			expect(nn.forward(input).output).not.toBe(first);
			expect(nn.forward(input).output).not.toBe(kept);
			expect(first).toEqual(kept);
		});
	});

	describe("train", () => {
		it("should return a finite loss value", () => {
			const nn = new NeuralNetwork(
				makeConfig({ learningRate: 0.01 as Percentage })
			);
			const input = new Float32Array([0.5, -0.3, 0.1, 0.8]);
			const target = new Float32Array([1, 0, 0]);

			const loss = nn.trainFrom(nn.forward(input), target);

			expect(typeof loss).toBe("number");
			expect(Number.isFinite(loss)).toBe(true);
		});

		it("should throw when input size mismatches", () => {
			const nn = new NeuralNetwork(makeConfig());

			expect(() =>
				nn.trainFrom(
					nn.forward(new Float32Array([1, 2])),
					new Float32Array([1, 0, 0])
				)
			).toThrow();
		});

		it("should throw when target size mismatches", () => {
			const nn = new NeuralNetwork(makeConfig());

			expect(() =>
				nn.trainFrom(
					nn.forward(new Float32Array([0.5, -0.3, 0.1, 0.8])),
					new Float32Array([1, 0])
				)
			).toThrow();
		});

		it("should clip gradients when norm exceeds gradientClipNorm", () => {
			const nn = new NeuralNetwork({
				neuronsByLayer: [1 as PositiveInt, 1 as PositiveInt],
				activationType: [ActivationType.Relu],
				initialisationType: InitialisationType.Zeros,
				normalisationType: NormalisationType.None,
				connectionType: ConnectionType.FullyConnected,
				useBias: false,
				gradientClipNorm: 1,
			});
			nn.setWeights(new Float32Array([100, 0]));
			const input = new Float32Array([1000]);
			const target = new Float32Array([0]);

			const loss = nn.trainFrom(nn.forward(input), target);

			expect(Number.isFinite(loss)).toBe(true);
		});
	});

	describe("getWeights / setWeights", () => {
		it("should return a Float32Array", () => {
			const nn = new NeuralNetwork(makeConfig());

			const weights = nn.getWeights();

			expect(weights).toBeInstanceOf(Float32Array);
		});

		it("parameterCount should match getWeights length", () => {
			const nn = new NeuralNetwork(makeConfig());

			expect(nn.parameterCount()).toBe(nn.getWeights().length);
		});

		it("setWeights should restore weights identical to getWeights", () => {
			const nn = new NeuralNetwork(makeConfig());
			const original = nn.getWeights();

			const copy = new Float32Array(original);
			nn.setWeights(copy);

			const restored = nn.getWeights();
			for (let i = 0; i < original.length; i++) {
				expect(restored[i]).toBe(original[i]);
			}
		});

		it("setWeights should throw on buffer length mismatch", () => {
			const nn = new NeuralNetwork(makeConfig());

			expect(() => nn.setWeights(new Float32Array(5))).toThrow();
		});
	});

	describe("single layer network", () => {
		it("should handle input-to-output direct connection", () => {
			const nn = new NeuralNetwork({
				neuronsByLayer: [4 as PositiveInt, 2 as PositiveInt],
				activationType: [ActivationType.Sigmoid],
				initialisationType: InitialisationType.Zeros,
				normalisationType: NormalisationType.None,
				connectionType: ConnectionType.FullyConnected,
			});

			const input = new Float32Array([0.5, -0.3, 0.1, 0.8]);
			const result = nn.forward(input);

			expect(result.output.length).toBe(2);
		});
	});

	describe("useBias disabled", () => {
		it("should create network with bias disabled", () => {
			const nn = new NeuralNetwork(makeConfig({ useBias: false }));
			const input = new Float32Array([0.5, -0.3, 0.1, 0.8]);

			const result = nn.forward(input);

			expect(result.output.length).toBe(3);
		});

		it("should train without bias", () => {
			const nn = new NeuralNetwork(makeConfig({ useBias: false }));
			const loss = nn.trainFrom(
				nn.forward(new Float32Array([0.5, -0.3, 0.1, 0.8])),
				new Float32Array([1, 0, 0])
			);
			expect(Number.isFinite(loss)).toBe(true);
		});
	});

	describe("dense-skip connection", () => {
		it("should add skip connection when input matches output size", () => {
			const nn = new NeuralNetwork({
				neuronsByLayer: [4 as PositiveInt, 4 as PositiveInt],
				activationType: [ActivationType.Relu],
				initialisationType: InitialisationType.Zeros,
				normalisationType: NormalisationType.None,
				connectionType: ConnectionType.DenseSkip,
			});

			const input = new Float32Array([0.5, -0.3, 0.1, 0.8]);
			const result = nn.forward(input);

			expect(result.output.length).toBe(4);
		});
	});

	describe("seeded rng", () => {
		const seeded = (seed: number) =>
			new NeuralNetwork(
				makeConfig({
					initialisationType: InitialisationType.Xavier,
					biasInitialisationType: InitialisationType.Random,
					rng: makePRNG(seed),
				})
			).getWeights();

		it("should initialise identical weights for the same seed", () => {
			expect(seeded(7)).toEqual(seeded(7));
		});

		it("should initialise different weights for different seeds", () => {
			expect(seeded(7)).not.toEqual(seeded(8));
		});
	});
});
