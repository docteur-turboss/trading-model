import { describe, expect, it, jest } from "@jest/globals";
import { FeatureVector } from "@trading-model/model-runtime/feature-vector";
import { makePRNG } from "@trading-model/model-runtime/prng";
import type {
	PositiveInt,
	Probability,
} from "@trading-model/primitives/primitives";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import { GeneticAlgorithmRunner } from "../../../../src/domain/genetic-algorithm/ga-runner";
import { NoopGaTelemetry } from "../../../../src/domain/genetic-algorithm/ga-telemetry";
import { makeTradingAgentBackend } from "../../../../src/domain/genetic-algorithm/rl-backend";
import { marketStep, stubBackend } from "../../../support/ga-fixtures";

const WINDOW_SETS = [
	{
		id: "w1",
		train: [marketStep([0.1, 0.2, 0.3], 100)],
		validation: [marketStep(undefined, 100)],
	},
];

const makeRunner = (extra: Record<string, unknown> = {}) =>
	new GeneticAlgorithmRunner({
		windowSets: WINDOW_SETS,
		backendFactory: () => stubBackend(),
		...extra,
	});

const initRunner = (size: number, extra: Record<string, unknown> = {}) => {
	const runner = makeRunner(extra);
	runner.processor.initialise({
		seeding: { envSeed: 42, mutationSeed: 42, networkSeed: 42 },
		population: {
			size: size as PositiveInt,
			elitismFraction: 0.2 as Probability,
			survivorFraction: 0.5 as Probability,
		},
	});
	return runner;
};

describe("makeTradingAgentBackend", () => {
	it("forwardPass has no side effect on the agent", () => {
		const backend = makeTradingAgentBackend(
			createDefaultGenome("test"),
			makePRNG(1)
		);
		const output = backend.forwardPass(new FeatureVector()).slice();

		expect(backend.forwardPass(new FeatureVector())).toEqual(output);
		expect(Number(backend.getPnL())).toBe(0);
	});
});

describe("GeneticAlgorithmRunner", () => {
	it("initialises a population of unique genomes, with no best yet", () => {
		const runner = initRunner(5);
		const pop = runner.processor.population;
		expect(pop.length).toBe(5);
		expect(new Set(pop.map((g) => g.id)).size).toBe(pop.length);
		expect(runner.processor.generation).toBe(0);
		expect(runner.processor.lastBestGenome).toBeUndefined();
	});

	it("should run a single generation and produce a context", async () => {
		const onGeneration = jest.fn<(...args: any[]) => any>();
		const runner = initRunner(10, { onGeneration });
		expect(runner.processor.archiveBest).toBeUndefined();
		const ctx = await runner.processor.runGeneration();
		expect(ctx.generation).toBe(1);
		expect(ctx.population.length).toBe(10);
		expect(onGeneration).toHaveBeenCalledTimes(1);
		expect(ctx.bestFitness).toBeGreaterThan(Number.NEGATIVE_INFINITY);
		expect(runner.processor.archiveBest?.genome.id).toBeDefined();
	});

	it("should evaluate one genome only when the time budget is already spent mid-generation", async () => {
		const countCalls = async (startTime?: number, signal?: AbortSignal) => {
			const factory = jest.fn((..._a: any[]) => stubBackend());
			const runner = initRunner(4, { backendFactory: factory, signal });
			await runner.processor.runGeneration(startTime);
			return factory.mock.calls.length;
		};
		const full = await countCalls();
		expect(await countCalls(0)).toBe(full / 4);
		expect(await countCalls(undefined, AbortSignal.abort())).toBe(full / 4);
	});
});

describe("full GA loop", () => {
	// ~0.3 s locally, but the CI coverage run (all workspaces in parallel) once
	// took over 5 s on the first one (PR #479). jest.setTimeout here applies to
	// the whole file, not to this block only.
	jest.setTimeout(20_000);

	it("should stop on stagnation with the default control", async () => {
		const runner = makeRunner();
		const result = await runner.run();
		expect(result).toBe(runner.processor.lastBestGenome);
		expect(typeof result.id).toBe("string");
	});

	it("reports a stop on the time budget, and no other stop", async () => {
		const stops = async (timeBudgetMs: number) => {
			const timeBudgetExceeded = jest.fn();
			await makeRunner({
				initialControl: {
					termination: {
						stagnationPatience: 1000,
						maxGenerations: 2,
						timeBudgetMs,
					},
				} as any,
				telemetry: { ...NoopGaTelemetry, timeBudgetExceeded },
			}).run();
			return timeBudgetExceeded.mock.calls.length;
		};
		expect(await stops(0)).toBe(1);
		expect(await stops(3_600_000)).toBe(0);
	});

	it("should end after the current generation once its signal is aborted (ADR-0044)", async () => {
		const stop = new AbortController();
		const runner = makeRunner({
			initialControl: {
				termination: {
					stagnationPatience: 1000,
					maxGenerations: 100,
					timeBudgetMs: 3_600_000,
				},
			} as any,
			onGeneration: (ctx: { generation: number }) => {
				if (ctx.generation === 2) {
					stop.abort();
				}
			},
			signal: stop.signal,
		});
		const result = await runner.run();
		expect(runner.processor.generation).toBe(2);
		expect(result).toBe(runner.processor.lastBestGenome);
	});
});
