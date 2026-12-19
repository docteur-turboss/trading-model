import { createHash } from "node:crypto";
import { describe, expect, it } from "@jest/globals";
import { AGENT_STATE_DIM } from "../../../src/agent/agent-state";
import { FEATURE_DIM } from "../../../src/feature-vector-codec";
import type { ModelManifest } from "../../../src/model-manifest";
import {
	encoderInference,
	encoderLayout,
	encoderWeights,
	withEncoderComponents,
	zeroLayers,
} from "../../../src/neural-network/encoder-layout";
import { parameterCount } from "../../../src/neural-network/network-serialization";
import { ActivationType } from "../../../src/neural-network/type";
import type { PolicyGenome } from "../../../src/replay";

const inputDim = FEATURE_DIM + AGENT_STATE_DIM;
const encoder = { vectorSize: 2, hiddenLayers: [] };
const genome: PolicyGenome = {
	network: {
		inputDim,
		outputDim: 3,
		hiddenLayers: [{ neurons: 4, activation: ActivationType.Tanh }],
		normalization: "none" as never,
		inputMask: [true, true],
		encoders: { "0": encoder, "1": encoder },
	},
	rl: { horizon: { frameSkip: 1 } },
};
const layout = encoderLayout(genome);
if (!layout) {
	throw new Error("layout");
}
const sizes = layout.encoders.map(
	(part) =>
		encoderWeights(layout, new Float32Array(1e6)).get(part.group)?.length
);
const encoderSize = (sizes[0] ?? 0) + (sizes[1] ?? 0);
const total =
	encoderSize + parameterCount(zeroLayers(layout.head.neuronsByLayer ?? []));
const weights = Float32Array.from({ length: total }, (_, i) => Math.sin(i));

const bytes = (floats: Float32Array) => new Uint8Array(floats.buffer);
const sha = (data: Uint8Array) =>
	createHash("sha256").update(data).digest("hex");
const version = "v1";

/** An encoder component of `floats`; `badSha` records a wrong digest in its manifest. */
function component(id: string, floats: Float32Array, badSha = false) {
	const data = bytes(floats);
	return {
		manifest: {
			symbol: id,
			version,
			weights: { sha256: badSha ? "0" : sha(data), length: floats.length },
		},
		weights: { bytes: data },
		ref: { id, role: "encoder", version, sha256: sha(data) },
	};
}

function setup(parts: ReturnType<typeof component>[], extra = genome) {
	const byId = new Map(parts.map((part) => [part.ref.id, part]));
	const trainer = {
		manifest: async (symbol: string) => byId.get(symbol)?.manifest,
		weights: async (symbol: string) => byId.get(symbol)?.weights,
	};
	const manifest = {
		symbol: "BTC",
		version,
		genome: extra,
		components: [
			...parts.map((part) => part.ref),
			{ symbol: "analyst.x", version, role: "analyst" },
		],
	};
	return [trainer, manifest] as unknown as [
		Parameters<typeof withEncoderComponents>[0],
		ModelManifest,
	];
}

describe("encoderInference", () => {
	it("replays a layout on its weights, refuses a wrong length", () => {
		const out = encoderInference(layout, weights).forward(
			new Float32Array(inputDim).fill(0.5)
		);
		expect(out).toBeDefined();
		expect(() => encoderInference(layout, weights.slice(1))).toThrow();
	});
});

describe("withEncoderComponents", () => {
	const [first, second] = [...layout.encoders.keys()].map((i) => sizes[i] ?? 0);
	const fresh = (size: number, base: number) =>
		Float32Array.from({ length: size }, (_, i) => base + i);

	it("replaces each encoder slice by its component, keeps the head", async () => {
		const [a, b] = [fresh(first, 100), fresh(second, 200)];
		const [trainer, manifest] = setup([component("e0", a), component("e1", b)]);
		const merged = await withEncoderComponents(trainer, manifest, weights);
		expect(merged.slice(0, first)).toEqual(a);
		expect(merged.slice(first, encoderSize)).toEqual(b);
		expect(merged.slice(encoderSize)).toEqual(weights.slice(encoderSize));
	});

	it("returns the weights as they are without encoder component", async () => {
		const [trainer, manifest] = setup([]);
		expect(await withEncoderComponents(trainer, manifest, weights)).toBe(
			weights
		);
	});

	it("refuses a wrong sha256, a wrong count, a wrong size, a nameless ref", async () => {
		const [a, b] = [fresh(first, 1), fresh(second, 2)];
		const [t1, m1] = setup([component("e0", a, true), component("e1", b)]);
		await expect(withEncoderComponents(t1, m1, weights)).rejects.toThrow(
			/sha256/
		);
		const [t2, m2] = setup([component("e0", a)]);
		await expect(withEncoderComponents(t2, m2, weights)).rejects.toThrow(
			/1 encoders/
		);
		const [t3, m3] = setup([
			component("e0", fresh(first + 1, 1)),
			component("e1", b),
		]);
		await expect(withEncoderComponents(t3, m3, weights)).rejects.toThrow(
			/does not fit/
		);
		const [t4, m4] = setup([component("e0", a), component("e1", b)]);
		delete (m4.components as { id?: string }[])[0].id;
		await expect(withEncoderComponents(t4, m4, weights)).rejects.toThrow(
			/no id/
		);
	});
});
