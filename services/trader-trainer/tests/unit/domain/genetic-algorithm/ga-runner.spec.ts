import { describe, expect, it, jest } from "@jest/globals";
import type { Probability } from "@trading-model/primitives/primitives";
import { Cash, PositiveInt } from "@trading-model/primitives/primitives";

jest.mock("../../../../src/domain/agent/trading-agent", () => {
	const makeMockAgent = () => ({
		forwardPass: jest.fn((..._args: any[]) => ({
			output: new Float32Array([0.5, 0.5, 0.5]),
		})),
		getWeights: jest.fn((..._args: any[]) => new Float32Array([0.1, 0.2])),
		parameterCount: jest.fn((..._args: any[]) => 2),
		setWeights: jest.fn<(...args: any[]) => any>(),
		remember: jest.fn<(...args: any[]) => any>(),
		replay: jest.fn((..._args: any[]) => 0),
		step: jest.fn((..._args: any[]) => ({ reward: 1, actionIndex: 0 })),
		resetEpisode: jest.fn<(...args: any[]) => any>(),
		wallet: {
			getPnL: jest.fn((..._args: any[]) => 50),
		},
	});
	return {
		__esModule: true,
		default: jest
			.fn<(...args: any[]) => any>()
			.mockImplementation(makeMockAgent),
		TradingAgent: jest
			.fn<(...args: any[]) => any>()
			.mockImplementation(makeMockAgent),
	};
});

import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import { GeneticAlgorithmRunner } from "../../../../src/domain/genetic-algorithm/ga-runner";
import { createGAControlGenome } from "../../../../src/domain/genetic-algorithm/genome-control";
import { makeTradingAgentBackend } from "../../../../src/domain/genetic-algorithm/rl-backend";
import { marketStep, stubBackend } from "../../../support/ga-fixtures";

const population = (size: number) => ({
	size: size as PositiveInt,
	elitismFraction: 0.2 as Probability,
	survivorFraction: 0.5 as Probability,
});

const makeWindowSets = (trainLength: 1 | 2) => [
	{
		id: "w1",
		train: [
			marketStep([0.1, 0.2, 0.3], 100),
			marketStep([0.4, 0.5, 0.6], 101),
		].slice(0, trainLength),
		validation: [marketStep(undefined, 100), marketStep(undefined, 101)].slice(
			0,
			trainLength
		),
	},
];

const makeRunner = (extra: Record<string, unknown> = {}) =>
	new GeneticAlgorithmRunner({
		windowSets: makeWindowSets(1),
		backendFactory: () => stubBackend(),
		...extra,
	});

const initRunner = (size: number, extra: Record<string, unknown> = {}) => {
	const runner = makeRunner(extra);
	runner.processor.initialise({
		seeding: { envSeed: 42, mutationSeed: 42, networkSeed: 42 },
		population: population(size),
	});
	return runner;
};

describe("makeTradingAgentBackend", () => {
	it("delegates to the agent, and forwardPass has no side effect", () => {
		const backend = makeTradingAgentBackend(createDefaultGenome("test"));
		const { TradingAgent } = jest.requireMock(
			"../../../../src/domain/agent/trading-agent"
		) as { TradingAgent: jest.Mock };
		const agent = TradingAgent.mock.results.at(-1)?.value as Record<
			string,
			jest.Mock
		>;

		expect(backend.forwardPass(marketStep().features)).toEqual(
			new Float32Array([0.5, 0.5, 0.5])
		);
		expect(agent.step).not.toHaveBeenCalled();
		expect(agent.remember).not.toHaveBeenCalled();
		expect(backend.step(marketStep()).reward).toBe(1);
		expect(backend.getPnL()).toBe(50);
		expect(() => backend.resetEpisode()).not.toThrow();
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

	it("should track stagnation when fitness does not improve", async () => {
		const runner = initRunner(2);
		const ctx1 = await runner.processor.runGeneration();
		const ctx2 = await runner.processor.runGeneration();
		expect(ctx2.stagnation).toBeGreaterThanOrEqual(ctx1.stagnation);
	});

	it("should evaluate one genome only when the time budget is already spent mid-generation", async () => {
		const countCalls = async (startTime?: number) => {
			const factory = jest.fn((..._a: any[]) => stubBackend());
			const runner = initRunner(4, { backendFactory: factory });
			await runner.processor.runGeneration(startTime);
			return factory.mock.calls.length;
		};
		const full = await countCalls();
		expect(await countCalls(0)).toBe(full / 4);
	});
});

describe("full GA loop", () => {
	// ~0.3 s locally, but the CI coverage run (all workspaces in parallel) once
	// took over 5 s on the first one (PR #479). jest.setTimeout here applies to
	// the whole file, not to this block only.
	jest.setTimeout(20_000);

	it("should run full GA loop successfully", async () => {
		const runner = makeRunner({
			windowSets: makeWindowSets(2),
			initialControl: {
				population: {
					...createGAControlGenome().population,
					size: PositiveInt.of(2),
				},
				termination: {
					...createGAControlGenome().termination,
					maxGenerations: PositiveInt.of(4),
				},
			},
		});
		const result = await runner.run();
		expect(result).toBe(runner.processor.lastBestGenome);
		expect(runner.processor.generation).toBeGreaterThan(0);
		expect(runner.processor.generation).toBeLessThanOrEqual(4);
		expect(typeof result.id).toBe("string");
	});

	it("should exercise advanced GA branches (frameSkip, normalize, sparse, NSGA-II, weight crossover)", async () => {
		let factoryCallCount = 0;
		const mockBackendFactory = () => {
			const id = factoryCallCount++;
			return stubBackend({
				getWeights: () => new Float32Array([0.1, 0.2, 0.3]),
				getPnL: () => Cash.of(50 + id * 10),
			});
		};

		const runner = initRunner(5, {
			windowSets: makeWindowSets(2),
			backendFactory: mockBackendFactory,
		});

		for (let i = 0; i < 4; i++) {
			await runner.processor.runGeneration();
		}
		expect(runner.processor.lastBestGenome).toBeDefined();
	});

	it.each([
		["rewardThreshold", { rewardThreshold: 0 }],
		["stagnationPatience", { stagnationPatience: 0 }],
		["timeBudgetMs", { timeBudgetMs: 1 }],
	])("should exit run via %s", async (_name, limit) => {
		const runner = makeRunner({
			initialControl: {
				populationSize: 2,
				maxGenerations: 100,
				...limit,
			} as any,
		});
		const result = await runner.run();
		expect(runner.processor.generation).toBeLessThan(100);
		expect(result).toBe(runner.processor.lastBestGenome);
		expect(typeof result.id).toBe("string");
	});

	it("should end after the current generation once its signal is aborted (ADR-0058)", async () => {
		const stop = new AbortController();
		const runner = makeRunner({
			initialControl: {
				termination: {
					rewardThreshold: Number.POSITIVE_INFINITY,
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
