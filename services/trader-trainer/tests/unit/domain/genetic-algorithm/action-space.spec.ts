import { describe, expect, test } from "@jest/globals";
import {
	type ACTION_SET_IDS,
	ACTION_SETS,
} from "@trading-model/model-runtime/agent/action-mapper";
import type { PositiveInt } from "@trading-model/primitives/primitives";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import type { LamarckGenome } from "../../../../src/domain/genetic-algorithm/genome";
import { crossoverNetwork } from "../../../../src/domain/genetic-algorithm/genome-network/crossover";
import { mutateNetworkStructure } from "../../../../src/domain/genetic-algorithm/genome-network/mutation";

const withSet = (id: (typeof ACTION_SET_IDS)[number]): LamarckGenome => {
	const g = createDefaultGenome("g") as LamarckGenome;
	return {
		...g,
		network: {
			...g.network,
			actionSet: id,
			outputDim: ACTION_SETS[id].length as PositiveInt,
		},
	};
};

describe("action space gene", () => {
	test("crossover of two sets gives one parent's set and output size", () => {
		const a = withSet("sized_25_50_100").network;
		const b = createDefaultGenome("b").network;
		for (const r of [0.1, 0.9]) {
			const child = crossoverNetwork({ left: a, right: b, rng: () => r });
			expect(child.outputDim).toBe(
				ACTION_SETS[child.actionSet ?? "sell_hold_buy"].length
			);
		}
	});

	test("flag off: same seed gives the same network, no set key, no rng drawn for it", () => {
		const base = createDefaultGenome("m") as LamarckGenome;
		const draws = (gaControl: LamarckGenome["gaControl"]) => {
			let n = 0;
			const net = mutateNetworkStructure({
				genome: { ...base, gaControl },
				mutationConfig: base.mutation,
				rng: () => {
					n++;
					return 0.99;
				},
			});
			return { net, n };
		};
		const off = draws(base.gaControl);
		const on = draws({ ...base.gaControl, actionSetGene: true });
		expect(off.net).toEqual({
			...base.network,
			hiddenLayers: off.net.hiddenLayers,
			normalization: off.net.normalization,
		});
		expect("actionSet" in off.net).toBe(false);
		expect(off.net.outputDim).toBe(3);
		expect(on.n).toBe(off.n + 1);
		const same = crossoverNetwork({
			left: base.network,
			right: base.network,
			rng: () => 0.99,
		});
		expect("actionSet" in same).toBe(false);
	});
});
