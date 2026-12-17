import { describe, expect, it } from "@jest/globals";
import { PositiveInt } from "@trading-model/primitives/primitives";
import { inputGroupIndices } from "../../../src/agent/input-mask";
import type { NnTrainingDeps } from "../../../src/neural-network/backprop-engine";
import {
	EncoderNetwork,
	type GroupEncoder,
} from "../../../src/neural-network/encoder-network";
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
});
