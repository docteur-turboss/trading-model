import { describe, expect, test } from "@jest/globals";
import {
	type ACTION_SET_IDS,
	ACTION_SETS,
} from "@trading-model/model-runtime/agent/action-mapper";
import { policyNetworkConfig } from "@trading-model/model-runtime/replay";
import type { PositiveInt } from "@trading-model/primitives/primitives";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import type { LamarckGenome } from "../../../../src/domain/genetic-algorithm/genome";
import { crossoverNetwork } from "../../../../src/domain/genetic-algorithm/genome-network/crossover";
import {
	mutateNetworkStructure,
	TOPOLOGY_BOUNDS,
} from "../../../../src/domain/genetic-algorithm/genome-network/mutation";

import { NeuralNetwork } from "../../../../src/domain/neural-network/neural-network";

const base = createDefaultGenome("t") as LamarckGenome;
const layer = base.network.hiddenLayers[0];
const withLayers = (neurons: number[]): LamarckGenome["network"] => ({
	...base.network,
	hiddenLayers: neurons.map((n) => ({ ...layer, neurons: n as PositiveInt })),
});

describe("topology genes (FEATURE_TOPOLOGY_GENES)", () => {
	const mutate = (
		topologyGene?: boolean,
		neurons = [500, 500, 500, 500, 500, 2]
	) =>
		mutateNetworkStructure({
			genome: {
				...base,
				network: withLayers(neurons),
				gaControl: {
					...base.gaControl,
					...(topologyGene !== undefined && { topologyGene }),
				},
			},
			mutationConfig: base.mutation,
			rng: () => 0.99,
		}).hiddenLayers.map((l) => l.neurons);

	test("flag off or absent: same genome, no bound; on: clamped", () => {
		expect(mutate(false)).toEqual(mutate());
		expect(mutate()).toEqual([500, 500, 500, 500, 500, 2]);
		expect(mutate(true)).toEqual(new Array(4).fill(TOPOLOGY_BOUNDS.maxNeurons));
		expect(mutate(true, [2])).toEqual([TOPOLOGY_BOUNDS.minNeurons]);
	});

	const net = (n: LamarckGenome["network"]) =>
		new NeuralNetwork({ ...policyNetworkConfig(n), rng: () => 0.5 });

	test.each([
		[
			[64, 32],
			[64, 32, 16, 8],
		],
		[[64, 32, 16, 8], [16]],
		[[10], [128, 8]],
	])("parents %j and %j cross into a valid network", (a, b) => {
		for (const r of [0.1, 0.9]) {
			const child = crossoverNetwork({
				left: withLayers(a),
				right: withLayers(b),
				rng: () => r,
			});
			expect(child.hiddenLayers.length).toBeLessThanOrEqual(
				Math.max(a.length, b.length)
			);
			const n = net(child);
			expect(() => n.setWeights(n.getWeights())).not.toThrow();
		}
	});

	test("evolved topology: weights reloaded give the same output", () => {
		const g = withLayers([128, 8]);
		const x = new Float32Array(g.inputDim).fill(0.3);
		const a = net(g);
		const b = new NeuralNetwork({ ...policyNetworkConfig(g), rng: () => 0.1 });
		b.setWeights(a.getWeights());
		expect(Array.from(b.forward(x).output)).toEqual(
			Array.from(a.forward(x).output)
		);
	});
});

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
