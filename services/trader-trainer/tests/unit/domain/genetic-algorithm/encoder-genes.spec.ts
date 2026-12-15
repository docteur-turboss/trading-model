import { describe, expect, test } from "@jest/globals";
import { makePRNG } from "@trading-model/model-runtime/prng";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import type { LamarckGenome } from "../../../../src/domain/genetic-algorithm/genome";
import { crossoverNetwork } from "../../../../src/domain/genetic-algorithm/genome-network/crossover";
import { mutateNetworkStructure } from "../../../../src/domain/genetic-algorithm/genome-network/mutation";
import type { EncoderGenome } from "../../../../src/domain/genetic-algorithm/genome-network/types";

const base = createDefaultGenome("t") as LamarckGenome;
const masked: LamarckGenome = {
	...base,
	network: { ...base.network, inputMask: [true, false, true] },
};
const mutate = (
	genome: LamarckGenome,
	encoderGene?: boolean,
	rng = makePRNG(7)
) =>
	mutateNetworkStructure({
		genome: {
			...genome,
			gaControl: {
				...genome.gaControl,
				...(encoderGene !== undefined && { encoderGene }),
			},
		},
		mutationConfig: genome.mutation,
		rng,
	});
const enc = (vectorSize: number): EncoderGenome => ({
	vectorSize,
	hiddenLayers: [{ ...base.network.hiddenLayers[0] }],
});

describe("encoder genes (FEATURE_SHARED_ENCODERS)", () => {
	test("flag off: same network as a genome without the gene, no encoders", () => {
		const { encoderGene: _off, ...control } = base.gaControl;
		const bare = { ...masked, gaControl: control } as LamarckGenome;
		const out = mutate(masked, false);
		expect(out).toEqual(mutate(bare));
		expect(out.encoders).toBeUndefined();
	});

	test("encoders follow the mutated mask, not the old one", () => {
		const stale = {
			...masked,
			network: {
				...masked.network,
				encoders: { "0": enc(16), "1": enc(16) },
			},
		};
		for (let seed = 0; seed < 40; seed++) {
			const rng = makePRNG(seed);
			const out = mutate(stale, true, rng);
			const active = (out.inputMask ?? []).flatMap((on, g) =>
				on ? [String(g)] : []
			);
			expect(Object.keys(out.encoders ?? {})).toEqual(active);
		}
	});

	test("vector size in {16,32,64,128}, last layer equals it, depth bounded", () => {
		for (let seed = 1; seed < 40; seed++) {
			const rng = makePRNG(seed);
			for (const e of Object.values(mutate(masked, true, rng).encoders ?? {})) {
				expect([16, 32, 64, 128]).toContain(e.vectorSize);
				expect(e.hiddenLayers.at(-1)?.neurons).toBe(e.vectorSize);
				expect(e.hiddenLayers.length).toBeLessThanOrEqual(4);
			}
		}
	});

	test("no mask: one encoder for the whole input", () => {
		expect(Object.keys(mutate(base, true).encoders ?? {})).toEqual(["0"]);
	});

	test("different sizes cross by group; a cut group gets no encoder", () => {
		const child = crossoverNetwork({
			left: {
				...base.network,
				inputMask: [true, true, false],
				encoders: { "0": enc(16), "1": enc(16), "2": enc(16) },
			},
			right: {
				...base.network,
				inputMask: [true, true, false],
				encoders: { "1": enc(128), "2": enc(128) },
			},
			rng: () => 0.9,
		});
		expect(Object.keys(child.encoders ?? {})).toEqual(["0", "1"]);
		expect(child.encoders?.["1"].vectorSize).toBe(128);
		expect(child.encoders?.["0"].vectorSize).toBe(16);
	});
});
