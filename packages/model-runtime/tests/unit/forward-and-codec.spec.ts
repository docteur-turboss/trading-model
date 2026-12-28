import { describe, expect, test } from "@jest/globals";
import { FeatureVector } from "../../src/feature-vector";
import { FEATURE_DIM } from "../../src/feature-vector-codec";
import { FeedForwardEngine } from "../../src/neural-network/feed-forward-engine";
import {
	getWeights,
	parameterCount,
	setWeights,
} from "../../src/neural-network/network-serialization";
import {
	ActivationType,
	ConnectionType,
	type LayerMemory,
	mergeConfig,
} from "../../src/neural-network/type";

function layer(
	fanIn: number,
	fanOut: number,
	w: number,
	b: number
): LayerMemory {
	const z = () => new Float32Array(fanOut);
	return {
		fanIn,
		fanOut,
		weights: new Float32Array(fanIn * fanOut).fill(w),
		bias: new Float32Array(fanOut).fill(b),
		gradW: new Float32Array(fanIn * fanOut),
		gradB: z(),
	} as unknown as LayerMemory;
}

const { Linear, Sigmoid } = ActivationType;
const { FullyConnected, DenseSkip, ResidualConnection } = ConnectionType;

/** Unit weights, no bias, one linear hidden layer. */
function forward(
	connectionType: ConnectionType,
	neurons: number[],
	input: Float32Array,
	{ bias = 0, last = Linear } = {}
) {
	const [inputs, hidden, outputs] = neurons;
	const config = mergeConfig({
		neuronsByLayer: neurons as never,
		activationType: [Linear, last],
		connectionType,
	});
	return new FeedForwardEngine(config, [
		layer(inputs, hidden, 1, 0),
		layer(hidden, outputs, 1, bias),
	]).forward(input);
}

describe("FeedForwardEngine", () => {
	test("keeps pre-activations apart from outputs, input untouched and uncopied", () => {
		const input = new Float32Array([1, 2]);
		const ctx = forward(FullyConnected, [2, 2, 1], input, {
			bias: 1,
			last: Sigmoid,
		});
		// layer 1: [3, 3]; layer 2: 3 + 3 + 1
		expect(Array.from(ctx.layerZValues[1])).toEqual([7]);
		expect(ctx.output[0]).toBeCloseTo(1 / (1 + Math.exp(-7)));
		expect(ctx.input).toBe(input);
		expect(Array.from(input)).toEqual([1, 2]);
	});

	test.each([
		["fully connected", FullyConnected, [2, 2, 1], [1, 2], [3, 3], 6],
		["dense-skip", DenseSkip, [2, 2, 1], [1, 2], [4, 5], undefined],
		["residual", ResidualConnection, [2, 2, 1], [1, 2], [4, 5], 9],
		["residual padded", ResidualConnection, [2, 3, 1], [1, 2], [4, 5, 3], 12],
		["residual cut", ResidualConnection, [3, 2, 1], [1, 2, 3], [7, 8], 15],
	])("%s: hidden layer output", (_name, type, neurons, input, hidden, out) => {
		const ctx = forward(type, neurons, new Float32Array(input));
		expect(Array.from(ctx.layerOutputs[0])).toEqual(hidden);
		if (out !== undefined) {
			expect(Array.from(ctx.output)).toEqual([out]);
		}
	});

	test("rejects a wrong input size", () => {
		expect(() =>
			forward(FullyConnected, [2, 2, 1], new Float32Array(3))
		).toThrow(/Expected input size 2/);
	});
});

describe("network serialization", () => {
	test("round-trips weights and validates lengths", () => {
		const layers = [layer(2, 2, 1, 0), layer(2, 1, 1, 1)];
		expect(parameterCount(layers)).toBe(9);
		const flat = getWeights(layers);
		const other = [layer(2, 2, 0, 0), layer(2, 1, 0, 0)];
		setWeights(other, flat);
		expect(getWeights(other)).toEqual(flat);
		expect(() => setWeights(other, new Float32Array(1))).toThrow(/mismatch/);
	});
});

describe("feature vector codec", () => {
	test("encode then decode restores every input", () => {
		const data = Float32Array.from({ length: FEATURE_DIM }, (_, i) => i + 1);
		const fv = new FeatureVector(data);
		expect(fv.candle.close).toBe(1);
		expect(fv.bias).toBe(FEATURE_DIM);
		expect(fv.toFloat32Array()).toEqual(data);
	});

	test("signals are a view of the decoded buffer with the same values", () => {
		const data = Float32Array.from({ length: FEATURE_DIM + 3 }, (_, i) => i);
		const fv = new FeatureVector(data);
		expect(fv.signals).toEqual(data.slice(FEATURE_DIM));
		expect(fv.signals.buffer).toBe(data.buffer);
	});
});
