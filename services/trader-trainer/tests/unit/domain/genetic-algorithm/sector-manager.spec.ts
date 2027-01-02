import { describe, expect, it } from "@jest/globals";
import { makePRNG } from "@trading-model/model-runtime/prng";
import {
	allocatorInputDim,
	allocatorOutputDim,
	poolSignals,
	sectorDecision,
	signalWidth,
} from "@trading-model/model-runtime/sector-replay";
import { PositiveInt } from "@trading-model/primitives/primitives";
import {
	allocatorBars,
	allocatorFitness,
	portfolioOf,
	runAllocatorSession,
} from "../../../../src/domain/genetic-algorithm/allocator";
import {
	network,
	networkConfig,
} from "../../../../src/domain/genetic-algorithm/analyst";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import type { LamarckGenome } from "../../../../src/domain/genetic-algorithm/genome";
import { createDecisionGenome } from "../../../../src/domain/genetic-algorithm/genome-rl/decision";
import {
	managerFitness,
	runManagerSession,
	sectorBars,
	trainManager,
} from "../../../../src/domain/genetic-algorithm/sector-manager";
import { marketStep } from "../../../support/ga-fixtures";

/** Frozen analyst with `classes` outputs, zero weights: a uniform class distribution. */
function analyst(classes: number): LamarckGenome {
	const base = createDefaultGenome(`a${classes}`);
	const genome = {
		...base,
		network: {
			...base.network,
			inputDim: PositiveInt.of(18),
			outputDim: PositiveInt.of(classes),
		},
	};
	return {
		...genome,
		trainedWeights: new Float32Array(network(genome).parameterCount()),
	};
}

/** `length` bars from `start`, the price moving by `move` each bar. */
function steps(length: number, move: number, start = 0) {
	let price = 100;
	return Array.from({ length }, (_, idx) => {
		const step = {
			...marketStep(new Array(18).fill(0.5), price),
			timestamp: start + idx,
		};
		price *= 1 + move;
		return step;
	});
}

const window = (move: number, start = 0) => {
	const all = steps(60, move, start);
	return {
		id: "w",
		train: all.slice(0, 40),
		validation: all.slice(40, 50),
		test: all.slice(50),
	};
};

const MANAGER = (() => {
	const base = createDefaultGenome("m");
	return {
		...base,
		network: {
			...base.network,
			inputDim: PositiveInt.of(10),
			outputDim: PositiveInt.of(2),
		},
	};
})();

describe("sector manager (ADR-0076 §4)", () => {
	it("reads the bars every asset has, narrower analysts padded with zeros to the widest N", () => {
		const bars = sectorBars(
			[window(0.01), window(-0.005, 5)],
			[analyst(3), analyst(5)],
			"train"
		);

		expect(bars).toHaveLength(34);
		expect(bars[0].signals.map((signal) => signal.length)).toEqual([5, 5]);
		expect(bars[0].signals[0]).toEqual([1 / 3, 1 / 3, 1 / 3, 0, 0]);
		expect(bars[0].returns[0]).toBeCloseTo(0.01);
	});

	it("learns the discretised targets: more weight on the asset that beats the sector, exposure up when it rises", () => {
		const analysts = [analyst(3), analyst(5)];
		const bars = sectorBars([window(0.01), window(-0.005)], analysts, "train");
		const rng = makePRNG(3);
		let trained: LamarckGenome = MANAGER;
		for (let pass = 0; pass < 5; pass++) {
			trained = trainManager(trained, bars, rng);
		}
		const nn = network(trained);
		const pooled = poolSignals(bars[0].signals, "mean");
		const { weights, exposure } = sectorDecision(
			bars[0].signals.map(
				(signal) => nn.forward(Float32Array.from([...signal, ...pooled])).output
			)
		);
		expect(weights[0]).toBeGreaterThan(weights[1]);
		expect(exposure).toBeGreaterThan(0.5);
		expect(managerFitness(trained, bars)).toBeGreaterThan(0);
	});

	it("evolves a population of managers whose network fits the sector replay", async () => {
		const result = await runManagerSession(
			[window(0.01), window(-0.005)],
			[analyst(3), analyst(5)],
			{
				generations: 2,
				populationSize: 4,
				timeBudgetMs: 60_000,
			}
		);

		expect(result.generation).toBe(2);
		expect(result.bestGenome.network).toMatchObject({
			inputDim: 10,
			outputDim: 2,
		});
		expect(result.bestGenome.trainedWeights?.length).toBeGreaterThan(0);
		expect(Number.isFinite(result.bestFitness)).toBe(true);
	});

	it("refuses to train (nothing published) when the assets share fewer than 2 bars", async () => {
		await expect(
			runManagerSession(
				[window(0.01), window(0.01, 1_000)],
				[analyst(3), analyst(5)],
				{ generations: 1, populationSize: 2, timeBudgetMs: 60_000 }
			)
		).rejects.toThrow("fewer than 2 shared bars");
	});

	it("trains the allocator as before without maxDrawdown and maxVar", async () => {
		const settings = {
			generations: 2,
			populationSize: 4,
			timeBudgetMs: 60_000,
		};
		const sector = async (move: number) => {
			const windowSets = [window(move), window(-move / 2)];
			const analysts = [analyst(3), analyst(5)];
			const manager = await runManagerSession(windowSets, analysts, settings);
			return { windowSets, analysts, manager: manager.bestGenome };
		};

		const sectors = [await sector(0.01), await sector(-0.02)];
		const limits = { maxExposureFraction: 0.5, maxConcentration: 1 };
		const { bestFitnessMeta, bestGenome, allocation } =
			await runAllocatorSession(sectors, limits, settings);
		expect(allocation.shares).toHaveLength(allocation.timestamps.length);
		expect(allocation.shares[0]).toHaveLength(sectors.length);
		expect(allocation.from).toBe(allocation.timestamps[0]);
		const portfolio = portfolioOf(allocation);
		expect(allocation.equity).toHaveLength(allocation.timestamps.length);
		expect(portfolio?.value).toBe(allocation.equity?.at(-1));
		expect(portfolio?.shares).toEqual(allocation.shares.at(-1));
		expect(portfolio?.losses).toBeLessThanOrEqual(0);
		expect(portfolio?.maxDrawdown).toBeGreaterThanOrEqual(0);
		expect(portfolioOf({ ...allocation, equity: undefined })).toBeUndefined();
		const long = steps(2110, 0.01);
		const longWindow = {
			id: "w",
			train: long.slice(0, 40),
			validation: long.slice(40, 2100),
			test: long.slice(2100),
		};
		const trimmed = await runAllocatorSession(
			[{ ...sectors[0], windowSets: [longWindow, longWindow] }],
			limits,
			settings
		);
		expect(trimmed.allocation.timestamps).toHaveLength(2000);
		expect(trimmed.allocation.equity?.[0]).toBeCloseTo(1, 1);
		expect(bestFitnessMeta).toMatchObject({ evaluatedOn: "test" });
		expect(bestFitnessMeta?.pnlCurve?.length).toBe(
			bestFitnessMeta?.benchmark?.length
		);
		const topK = bestGenome.rl.horizon.decision?.topK;
		expect(topK).toBeGreaterThanOrEqual(1);
		expect(topK).toBeLessThanOrEqual(8);
	});

	it("keeps the 2000 most recent validation bars of the allocation trace", async () => {
		const settings = {
			generations: 1,
			populationSize: 2,
			timeBudgetMs: 60_000,
		};
		const all = steps(2100, 0.001);
		const long = [
			{
				id: "w",
				train: all.slice(0, 40),
				validation: all.slice(40, 2090),
				test: all.slice(2090),
			},
		];
		const analysts = [analyst(3)];
		const manager = await runManagerSession(long, analysts, settings);
		const sectors = [
			{ windowSets: long, analysts, manager: manager.bestGenome },
		];
		const { allocation } = await runAllocatorSession(
			sectors,
			{ maxExposureFraction: 0.5, maxConcentration: 1 },
			settings
		);
		const bars = allocatorBars(sectors, "validation");
		expect(bars.length).toBeGreaterThan(2000);
		expect(allocation.timestamps).toHaveLength(2000);
		expect(allocation.shares).toHaveLength(2000);
		expect(allocation.timestamps).toEqual(
			bars.slice(-2000).map((bar) => bar.timestamp)
		);
		expect(allocation.from).toBe(bars[bars.length - 2000].timestamp);
	});

	it("filters the fitness to the topK strongest events, as the replay", async () => {
		const settings = {
			generations: 1,
			populationSize: 2,
			timeBudgetMs: 60_000,
		};
		const sector = async (move: number) => {
			const windowSets = [window(move), window(-move / 2)];
			const analysts = [analyst(3), analyst(5)];
			const manager = await runManagerSession(windowSets, analysts, settings);
			return { windowSets, analysts, manager: manager.bestGenome };
		};
		const sectors = [await sector(0.01), await sector(-0.02)];
		const widths = sectors.map(({ analysts }) =>
			Math.max(...analysts.map(signalWidth))
		);
		const bars = allocatorBars(sectors, "validation");
		const limits = { maxExposureFraction: 0.5, maxConcentration: 1 };
		const genome = (topK: number): LamarckGenome => {
			const base = createDefaultGenome("g");
			const alloc = {
				...base,
				network: {
					...base.network,
					inputDim: PositiveInt.of(allocatorInputDim(widths, limits)),
					outputDim: PositiveInt.of(allocatorOutputDim(sectors.length, limits)),
				},
				rl: {
					...base.rl,
					horizon: {
						...base.rl.horizon,
						decision: {
							...createDecisionGenome(),
							priceMove: 0.001,
							volumeMultiple: 0.001,
							topK: PositiveInt.of(topK),
						},
					},
				},
			};
			const nn = network(alloc, networkConfig(alloc, makePRNG(13)));
			return { ...alloc, trainedWeights: nn.getWeights() };
		};
		const all = allocatorFitness(genome(2), bars, limits);
		const one = allocatorFitness(genome(1), bars, limits);
		expect(Number.isFinite(one)).toBe(true);
		expect(one).not.toBeCloseTo(all, 8);
	});
});
