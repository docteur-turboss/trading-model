import { describe, expect, it } from "@jest/globals";
import { makePRNG } from "@trading-model/model-runtime/prng";
import { policyNetworkConfig } from "@trading-model/model-runtime/replay";
import { toAssetSignal } from "@trading-model/model-runtime/sector-replay";
import { PositiveInt } from "@trading-model/primitives/primitives";
import {
	type AnalystGenome,
	analystFitness,
	classBounds,
	classOf,
	rankCorrelation,
	runAnalystSession,
	trainAnalyst,
} from "../../../../src/domain/genetic-algorithm/analyst";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import type { MarketStep } from "../../../../src/domain/genetic-algorithm/genome";
import { NeuralNetwork } from "../../../../src/domain/neural-network/neural-network";
import { marketStep } from "../../../support/ga-fixtures";

/** Bar `i` returns -1 %, 0 or +1 % by `i % 3`, one-hot in its features: the next class is readable. */
function series(length: number) {
	let price = 100;
	return Array.from({ length }, (_, idx) => {
		const move = idx % 3;
		const oneHot = [0, 1, 2].map((cls) => (cls === move ? 1 : 0));
		const step = marketStep([...oneHot, ...new Array(15).fill(0)], price);
		price *= 1 + (move - 1) / 100;
		return step;
	});
}

/** Share of the steps whose greedy class is the one that occurred. */
function hitRate(genome: AnalystGenome, steps: MarketStep[]): number {
	const nn = new NeuralNetwork(policyNetworkConfig(genome.network));
	nn.setWeights(new Float32Array(genome.trainedWeights ?? []));
	const hits = steps.slice(0, -1).filter((step, idx) => {
		const qValues = nn.forward(step.features.toFloat32Array()).output;
		const ret = steps[idx + 1].price / step.price - 1;
		return (
			qValues.indexOf(Math.max(...qValues)) ===
			classOf(ret, genome.analyst.bounds)
		);
	});
	return hits.length / (steps.length - 1);
}

function genome(classes: number): AnalystGenome {
	const base = createDefaultGenome("a");
	return {
		...base,
		network: {
			...base.network,
			inputDim: PositiveInt.of(18),
			outputDim: PositiveInt.of(classes),
		},
		analyst: { classes, horizon: 1, bounds: [] },
	} as AnalystGenome;
}

describe("analyst (ADR-0076 §3)", () => {
	it("puts the class bounds at the quantiles of the returns", () => {
		const bounds = classBounds([9, 1, 8, 2, 7, 3, 6, 4, 5], 3);
		expect(bounds).toEqual([4, 7]);
		expect([1, 4, 6.9, 7, 9].map((ret) => classOf(ret, bounds))).toEqual([
			0, 1, 1, 2, 2,
		]);
	});

	it.each([
		[[1, 2, 3], [10, 20, 30], 1],
		[[1, 2, 3], [30, 20, 10], -1],
		[[1, 1, 1], [1, 2, 3], 0],
		[[1, 2, 2, 3], [1, 2, 2, 3], 1],
	])("rank correlation of %j and %j is %d", (a, b, expected) => {
		expect(rankCorrelation(a, b)).toBeCloseTo(expected);
	});

	it("is rewarded when the predicted class occurs: training learns the classes and their order", () => {
		const steps = series(301);
		const rng = makePRNG(1);
		let trained = genome(3);
		for (let pass = 0; pass < 5; pass++) {
			trained = trainAnalyst(trained, steps, rng);
		}
		expect(trained.analyst.bounds).toEqual([0, expect.closeTo(0.01)]);
		expect(hitRate(trained, steps)).toBeGreaterThan(0.9);
		expect(analystFitness(trained, steps)).toBeGreaterThan(0.9);
	});

	it("evolves N and the horizon within their bounds and returns the best analyst", async () => {
		const steps = series(120);
		const result = await runAnalystSession(
			[
				{
					id: "w",
					train: steps.slice(0, 80),
					validation: steps.slice(80, 100),
					test: steps.slice(100),
				},
			],
			{ generations: 2, populationSize: 4, timeBudgetMs: 60_000 }
		);
		const { analyst, network } = result.bestGenome;
		expect(result.generation).toBe(2);
		expect(analyst.classes).toBeGreaterThanOrEqual(3);
		expect(analyst.classes).toBeLessThanOrEqual(9);
		expect(analyst.bounds).toHaveLength(analyst.classes - 1);
		expect(network.outputDim).toBe(analyst.classes);
		expect(result.bestGenome.trainedWeights?.length).toBeGreaterThan(0);
	});

	it("leaves the analysts unchanged without the flag; with it, emits a bounded signal vector (#4185)", async () => {
		const steps = series(120);
		const run = (signalVector?: boolean) =>
			runAnalystSession(
				[{ id: "w", train: steps.slice(0, 80), validation: steps.slice(80) }],
				{
					generations: 2,
					populationSize: 4,
					timeBudgetMs: 60_000,
					signalVector,
				}
			);
		const [before, off, on] = [await run(), await run(false), await run(true)];
		expect(off.bestGenome).toEqual(before.bestGenome);
		expect(off.bestGenome.analyst.output).toBeUndefined();

		const { analyst, network, trainedWeights } = on.bestGenome;
		expect(analyst.output).toBe("vector");
		expect(network.outputDim).toBe(7);
		const nn = new NeuralNetwork(policyNetworkConfig(network));
		nn.setWeights(new Float32Array(trainedWeights ?? []));
		const [score, confidence, volatility, liquidity, horizon] = toAssetSignal(
			nn.forward(steps[0].features.toFloat32Array()).output,
			undefined,
			analyst
		);
		expect(Math.abs(score)).toBeLessThanOrEqual(1);
		expect(confidence).toBeGreaterThanOrEqual(0);
		expect(confidence).toBeLessThanOrEqual(1);
		expect(Math.min(volatility, liquidity)).toBeGreaterThanOrEqual(0);
		expect(horizon).toBe(analyst.horizon / 24);
	});
});
