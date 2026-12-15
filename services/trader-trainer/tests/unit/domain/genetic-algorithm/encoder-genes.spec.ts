import { describe, expect, test } from "@jest/globals";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import type { LamarckGenome } from "../../../../src/domain/genetic-algorithm/genome";
import { crossoverNetwork } from "../../../../src/domain/genetic-algorithm/genome-network/crossover";
import { mutateNetworkStructure } from "../../../../src/domain/genetic-algorithm/genome-network/mutation";

const base = createDefaultGenome("t") as LamarckGenome;
const masked: LamarckGenome = {
	...base,
	network: { ...base.network, inputMask: [true, false, true] },
};
const mutate = (
	genome: LamarckGenome,
	encoderGene?: boolean,
	rng = () => 0.3
) =>
	mutateNetworkStructure({
		genome: { ...genome, gaControl: { ...genome.gaControl, encoderGene } },
		mutationConfig: genome.mutation,
		rng,
	});

describe("encoder genes (FEATURE_SHARED_ENCODERS)", () => {
	test("flag off: no encoder gene, same network as without the flag", () => {
		expect(mutate(masked, false).encoders).toBeUndefined();
		expect(mutate(masked)).toEqual(mutate(masked, false));
	});

	test("flag on: one encoder per active group, none for a group the mask cuts", () => {
		const { encoders } = mutate(masked, true);
		expect(Object.keys(encoders ?? {})).toEqual(["0", "2"]);
	});

	test("genomes with different vector sizes cross without error, by group", () => {
		const sized = (vectorSize: number, groups: string[]) => ({
			...base.network,
			encoders: Object.fromEntries(
				groups.map((g) => [g, { vectorSize, hiddenLayers: [] }])
			),
		});
		const child = crossoverNetwork({
			left: sized(16, ["0", "1"]),
			right: sized(128, ["1", "2"]),
			rng: () => 0.9,
		});
		expect(Object.keys(child.encoders ?? {}).sort()).toEqual(["0", "1", "2"]);
		expect(child.encoders?.["1"].vectorSize).toBe(128);
		expect(child.encoders?.["0"].vectorSize).toBe(16);
	});
});
