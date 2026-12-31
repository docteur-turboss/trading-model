import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { setLogger } from "@trading-model/contracts/logger-registry";
import { FeatureVector } from "@trading-model/model-runtime/feature-vector";
import { makePRNG } from "@trading-model/model-runtime/prng";
import {
	DurationMs,
	type PositiveInt,
	Price,
} from "@trading-model/primitives/primitives";
import { GeneticAlgorithmRunner } from "../../../../src/domain/genetic-algorithm/ga-runner";
import type { GaTelemetry } from "../../../../src/domain/genetic-algorithm/ga-telemetry";
import type {
	GenerationContext,
	WindowSet,
} from "../../../../src/domain/genetic-algorithm/generation-types";
import type { MarketStep } from "../../../../src/domain/genetic-algorithm/genome";
import { createGAControlGenome } from "../../../../src/domain/genetic-algorithm/genome-control";
import {
	makeSeededBackendFactory,
	SIMULATOR_PARAMS,
} from "../../../../src/domain/genetic-algorithm/rl-backend";

const INPUT_DIM = 32;
const GENERATIONS = 2;

function makeMarket(length: number, seed: number): MarketStep[] {
	const rng = makePRNG(seed);
	let price = 100;
	return Array.from({ length }, () => {
		price *= 1 + (rng() - 0.5) * 0.04;
		return {
			features: new FeatureVector(
				Float32Array.from({ length: INPUT_DIM }, () => rng() * 2 - 1)
			),
			price: Price.of(price),
		};
	});
}

const WINDOW_SETS: WindowSet[] = [
	{ id: "w1", train: makeMarket(24, 1), validation: makeMarket(12, 2) },
	{ id: "w2", train: makeMarket(24, 3), validation: makeMarket(12, 4) },
];

/** Runs the real GA (no mock) for a few generations from a single seed. */
async function runGA(
	seed: number,
	costs?: { feeRate: number; executionCostRate: number }
) {
	const contexts: GenerationContext[] = [];
	const failures: string[] = [];
	const reported: number[] = [];
	const telemetry: GaTelemetry = {
		generationStarted: () => {},
		stagnationUpdated: () => {},
		evaluationFailed: (reason) => failures.push(reason),
		genomeEvaluated: () => {},
		bestFitnessUpdated: (fitness) => reported.push(fitness),
		timeBudgetExceeded: () => {},
	};
	const defaults = createGAControlGenome();
	const runner = new GeneticAlgorithmRunner({
		windowSets: WINDOW_SETS,
		backendFactory: makeSeededBackendFactory(seed, { costs }),
		telemetry,
		onGeneration: (ctx) => contexts.push(ctx),
		initialControl: {
			...defaults,
			population: { ...defaults.population, size: 4 as PositiveInt },
			termination: {
				...defaults.termination,
				maxGenerations: GENERATIONS as PositiveInt,
				timeBudgetMs: DurationMs.of(10 * 60 * 1_000),
			},
			seeding: { envSeed: seed, mutationSeed: seed, networkSeed: seed },
		},
	});

	const best = await runner.run();

	return {
		bestFitness: contexts.map((ctx) => ctx.bestFitness),
		populationIds: contexts.map((ctx) =>
			ctx.population.map((genome) => genome.id)
		),
		bestId: best.id,
		bestWeights: Array.from((best.trainedWeights ?? []) as ArrayLike<number>),
		failures,
		reported,
	};
}

describe("GA end-to-end replay", () => {
	setLogger({
		debug: jest.fn<(...args: any[]) => any>(),
		info: jest.fn<(...args: any[]) => any>(),
		warn: jest.fn<(...args: any[]) => any>(),
		error: jest.fn<(...args: any[]) => any>(),
	} as never);

	afterEach(() => {
		jest.restoreAllMocks();
	});

	it("should evaluate every genome for real, replay the same best score from the same seed without Math.random, and explore differently from another", async () => {
		const random = jest.spyOn(Math, "random");
		const first = await runGA(42);
		const second = await runGA(42);

		expect(first.failures).toEqual([]);
		expect(first.bestFitness).toHaveLength(GENERATIONS);
		expect(first.reported).toEqual(first.bestFitness);
		expect(first.bestFitness.every(Number.isFinite)).toBe(true);
		expect(first.bestWeights.length).toBeGreaterThan(0);
		expect(second).toEqual(first);
		expect(random).not.toHaveBeenCalled();
		expect((await runGA(43)).bestWeights).not.toEqual(first.bestWeights);
	}, 30_000);

	it("should publish the same genome with the crypto costs spelled out as with none, and score differently with another asset class's", async () => {
		const none = await runGA(42);
		const explicit = await runGA(42, {
			feeRate: SIMULATOR_PARAMS.feeRate,
			executionCostRate: SIMULATOR_PARAMS.executionCostRate,
		});
		const costly = await runGA(42, { feeRate: 0.01, executionCostRate: 0.01 });
		expect(explicit).toMatchObject({
			bestId: none.bestId,
			bestFitness: none.bestFitness,
			bestWeights: none.bestWeights,
		});
		expect(costly.bestFitness).not.toEqual(none.bestFitness);
	}, 30_000);
});
