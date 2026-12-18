import { describe, expect, test } from "@jest/globals";
import { makePRNG } from "@trading-model/model-runtime/prng";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import type { LamarckGenome } from "../../../../src/domain/genetic-algorithm/genome";
import { makeTradingAgentBackend } from "../../../../src/domain/genetic-algorithm/rl-backend";
import {
	keepHead,
	weightsOf,
} from "../../../../src/domain/genetic-algorithm/shared-trunk";
import {
	encoderLayout,
	encoderWeights,
} from "../../../../src/domain/neural-network/encoder-policy";

const plain = createDefaultGenome("t") as LamarckGenome;
const layer = plain.network.hiddenLayers[0];
const withEncoders: LamarckGenome = {
	...plain,
	network: {
		...plain.network,
		inputMask: [true, true],
		encoders: {
			"0": { vectorSize: 16, hiddenLayers: [layer] },
			"1": { vectorSize: 16, hiddenLayers: [] },
		},
	},
};
const state = new Float32Array(plain.network.inputDim).fill(0.5);

describe("encoder network backend (FEATURE_SHARED_ENCODERS)", () => {
	test("without encoder genes: the same weights as before, per seed", () => {
		const weights = (seed: number) =>
			makeTradingAgentBackend(plain, makePRNG(seed)).getWeights();
		expect(weights(3)).toEqual(weights(3));
		expect(weights(3).length).toBeGreaterThan(0);
	});

	test("trains the encoders; the head of a symbol stays apart, the encoders are shared", () => {
		const backend = makeTradingAgentBackend(withEncoders, makePRNG(3));
		const before = backend.getWeights();
		for (let i = 0; i < 4; i++) {
			backend.remember({
				state,
				action: 0,
				reward: 1,
				nextState: state,
				done: false,
			});
		}
		backend.replay(4, 0.9);
		const after = backend.getWeights();
		expect(after.length).toBe(before.length);
		expect(after).not.toEqual(before);

		const trained = { ...withEncoders, trainedWeights: after };
		const eur = keepHead(trained, "EUR");
		const [one, two] = [weightsOf(eur, "EUR"), weightsOf(eur, "BTC")];
		expect(one).toEqual(after);
		expect(two.subarray(0, 8)).toEqual(one.subarray(0, 8));
	});

	test("splits the flat weights into one slice per encoder, head left over", () => {
		const weights = makeTradingAgentBackend(
			withEncoders,
			makePRNG(3)
		).getWeights();
		const layout = encoderLayout(withEncoders);
		const slices = encoderWeights(layout!, weights);
		expect([...slices.keys()]).toEqual([0, 1]);
		expect(slices.get(0)).toEqual(weights.subarray(0, slices.get(0)!.length));
		const used = [...slices.values()].reduce(
			(sum, item) => sum + item.length,
			0
		);
		expect(used).toBeLessThan(weights.length);
	});
});
