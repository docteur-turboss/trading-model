import { describe, expect, it } from "@jest/globals";
import { PositiveInt } from "@trading-model/primitives/primitives";
import { inputGroupIndices } from "../../../src/agent/input-mask";
import type { NnTrainingDeps } from "../../../src/neural-network/backprop-engine";
import {
	EncoderNetwork,
	type GroupEncoder,
} from "../../../src/neural-network/encoder-network";
import { FeedForwardEngine } from "../../../src/neural-network/feed-forward-engine";
import {
	getWeights,
	setWeights,
} from "../../../src/neural-network/network-serialization";
import {
	ActivationType,
	ConnectionType,
	mergeConfig,
} from "../../../src/neural-network/type";
import { makePRNG } from "../../../src/prng";

const rng = makePRNG(1);
const random = (length: number) =>
	Float32Array.from({ length }, () => rng() - 0.5);

/** Learning rate 1: a step moves each weight by minus its gradient. */
function part(sizes: number[], connectionType: ConnectionType): NnTrainingDeps {
	const config = mergeConfig({
		neuronsByLayer: sizes.map((n) => PositiveInt.of(n)),
		activationType: sizes.slice(1).map(() => ActivationType.Tanh),
		learningRate: 1 as never,
		gradientClipNorm: 0,
		connectionType,
	});
	const layers = config.neuronsByLayer.slice(1).map((fanOut, i) => {
		const fanIn = config.neuronsByLayer[i];
		return {
			fanIn,
			fanOut,
			weights: random(fanIn * fanOut),
			bias: random(fanOut),
			gradW: new Float32Array(fanIn * fanOut),
			gradB: new Float32Array(fanOut),
		};
	});
	return { config, layers };
}

describe("EncoderNetwork", () => {
	it.each(Object.values(ConnectionType))(
		"gradient matches finite differences (%s)",
		(connection) => {
			// Group 1 (inputs 9..16) is cut: no encoder. One agent-state input.
			const [candle] = inputGroupIndices(18, 2);
			const encoders: GroupEncoder[] = [
				{ inputs: candle, ...part([10, 10, 3], connection) },
				{ inputs: [0, 1], ...part([2, 2], connection) },
			];
			const head = part([6, 6, 2], connection);
			const network = new EncoderNetwork(18, encoders, head);
			const input = random(19);
			const target = random(2);
			const loss = () =>
				network
					.forward(input)
					.output.reduce((sum, o, i) => sum + (o - target[i]) ** 2 / 2, 0);
			const layers = [...encoders, head].flatMap((p) => p.layers);
			const before = getWeights(layers);
			const numeric = before.map((w, i) => {
				const at = (value: number) => {
					const shifted = before.slice();
					shifted[i] = value;
					setWeights(layers, shifted);
					return loss();
				};
				return (at(w + 1e-3) - at(w - 1e-3)) / 2e-3;
			});
			setWeights(layers, before);
			expect(getWeights(layers)).toEqual(before);

			network.trainFrom(network.forward(input), target);

			getWeights(layers).forEach((w, i) => {
				expect(before[i] - w).toBeCloseTo(numeric[i], 2);
			});
		}
	);

	it("matches the spread-based reference bit for bit", () => {
		const encoders: GroupEncoder[] = [
			{ inputs: [3, 1, 4], ...part([3, 4, 2], ConnectionType.FullyConnected) },
			{ inputs: [0, 2], ...part([2, 3], ConnectionType.FullyConnected) },
		];
		const head = part([7, 5, 2], ConnectionType.FullyConnected);
		const network = new EncoderNetwork(6, encoders, head);
		const input = random(8);
		const parts = [...encoders, head].map(
			(p) => new FeedForwardEngine(p.config, p.layers)
		);
		const refEncoders = encoders.map((e, i) =>
			parts[i].forward(Float32Array.from(e.inputs, (at) => input[at]))
		);
		const token = refEncoders.flatMap((c) => [...c.output]);
		const refHead = parts[2].forward(
			Float32Array.from([...token, ...input.subarray(6)])
		);

		const got = network.forward(input);

		expect(got.head.input).toEqual(refHead.input);
		expect(got.output).toEqual(refHead.output);
		for (const [i, c] of got.encoders.entries()) {
			expect(c.output).toEqual(refEncoders[i].output);
		}
	});

	it("overwrites the arrays of a reused context with the same outputs", () => {
		const encoders: GroupEncoder[] = [
			{ inputs: [3, 1, 4], ...part([3, 4, 2], ConnectionType.FullyConnected) },
		];
		const head = part([4, 5, 2], ConnectionType.FullyConnected);
		const network = new EncoderNetwork(6, encoders, head);
		const first = network.forward(random(8));
		const input = random(8);
		const expected = network.forward(input).output.slice();

		const got = network.forward(input, first);

		expect(got.output).toBe(first.output);
		expect(got.head.input).toBe(first.head.input);
		expect(got.encoders[0].input).toBe(first.encoders[0].input);
		expect(got.output).toEqual(expected);
	});
});
