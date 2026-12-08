import { describe, expect, test } from "@jest/globals";
import {
	validateEvalResult,
	validateGenomeInputs,
} from "../../../../src/domain/genetic-algorithm/evaluation-validation";
import {
	adaptGAControl,
	checkTerminationConditions,
	createCrossoverGenome,
	createGAControlGenome,
	type GAControlGenome,
} from "../../../../src/domain/genetic-algorithm/genome-control";
import {
	buildParetoFronts,
	sortPopulation,
} from "../../../../src/domain/genetic-algorithm/pareto-processor";

const anyArgs = (value: unknown) => value as never;

function ctrlWith(
	size: number,
	elitism: number,
	survivors: number,
	episodes: number
): GAControlGenome {
	return {
		...createGAControlGenome(),
		population: {
			size,
			elitismFraction: elitism,
			survivorFraction: survivors,
		},
		evaluation: { episodesPerIndividual: episodes },
	} as GAControlGenome;
}

describe("pareto-processor", () => {
	test("buildParetoFronts averages fitness and efficiency and keeps order", () => {
		const metas = [{ efficiencyScore: 1 }, { efficiencyScore: 3 }] as never[];
		const genomes = [{ id: "a" }, { id: "b" }] as never[];
		const objs = [
			{ avgPnl: 2, sharpe: 2, negFlops: -1 },
			{ avgPnl: 1, sharpe: 1, negFlops: -2 },
		];
		const res = buildParetoFronts(genomes, objs, metas);
		expect(res.avgFit).toBe(2);
		expect(res.popWithMeta.map((m) => m.genome)).toEqual(genomes);
		expect(res.popWithMeta.map((m) => m.fitness)).toEqual([1, 3]);
		expect(res.popWithMeta[1].fitnessMeta).toBe(metas[1]);
		expect(res.popMeta.paretoRank).toEqual([0, 1]);
	});

	test("sortPopulation orders by rank, then by larger crowding distance", () => {
		const pop = ["a", "b", "c", "d"].map((id) => ({ id })) as never[];
		const meta = {
			objectives: [],
			paretoRank: [1, 0, 0, 1],
			crowdingDist: [5, 1, 2, 9],
		};
		const sorted = sortPopulation(pop, meta) as unknown as { id: string }[];
		expect(sorted.map((m) => m.id)).toEqual(["c", "b", "d", "a"]);
	});
});

describe("genome-control", () => {
	test("default genomes carry exact values", () => {
		expect(createCrossoverGenome()).toEqual({ probability: 0.7 });
		expect(createGAControlGenome()).toMatchObject({
			population: { size: 20, elitismFraction: 0.1, survivorFraction: 0.5 },
			termination: {
				stagnationPatience: 15,
				maxGenerations: 100,
				timeBudgetMs: 300_000,
			},
			seeding: { envSeed: 42, mutationSeed: 1337, networkSeed: 7 },
			evaluation: { episodesPerIndividual: 10 },
			mutationRate: 0.1,
			mutationStd: 0.05,
		});
	});

	test("adaptGAControl needs 3 points of history", () => {
		const ctrl = ctrlWith(20, 0.1, 0.5, 10);
		expect(adaptGAControl(ctrl, [1, 2], 20)).toBe(ctrl);
	});

	const UP = [1, 2, 3];
	const DOWN = [3, 2, 1];
	const BASE: Genes = [20, 0.1, 0.5, 10];
	const near = (value: number) => expect.closeTo(value) as unknown as number;
	type Genes = [number, number, number, number];
	type Expected = Partial<
		Record<"size" | "elitism" | "survivors" | "episodes", number>
	>;
	const row = (
		size: number,
		elitism: number,
		survivors: number,
		episodes: number
	): Expected => ({ size, elitism, survivors, episodes });

	test.each<[string, Genes, number[], number, Expected]>([
		["stagnation grows", BASE, DOWN, 11, row(22, near(0.12), 0.5, 11)],
		["thresholds are strict", BASE, DOWN, 5, row(20, 0.1, 0.5, 10)],
		["episodes grow at 7", BASE, DOWN, 7, { episodes: 11 }],
		["elitism grows at 9", BASE, DOWN, 9, { elitism: near(0.12) }],
		["growth is capped", [80, 0.3, 0.9, 30], DOWN, 20, row(80, 0.3, 0.9, 30)],
		[
			"growth reaches the caps",
			[79, 0.29, 0.88, 29],
			DOWN,
			20,
			row(80, near(0.3), near(0.88), 30),
		],
		[
			"improvement shrinks",
			[20, 0.1, 0.5, 20],
			UP,
			0,
			row(19, near(0.09), 0.5, 19),
		],
		["floors hold", [8, 0.05, 0.5, 10], UP, 0, row(8, 0.05, 0.5, 10)],
		[
			"shrink reaches the floors",
			[9, 0.06, 0.5, 11],
			UP,
			0,
			{ size: 8, elitism: near(0.05), episodes: 10 },
		],
		[
			"flat history",
			[20, 0.1, 0.5, 20],
			[2, 2, 2],
			0,
			{ size: 20, episodes: 20 },
		],
		[
			"only the last 5 points count",
			[20, 0.1, 0.5, 20],
			[0, 9, 5, 4, 3, 2, 1],
			0,
			{ size: 20 },
		],
	])("adaptGAControl: %s", (_name, genes, history, stagnation, expected) => {
		const out = adaptGAControl(ctrlWith(...genes), history, stagnation);
		expect({
			size: out.population.size,
			elitism: out.population.elitismFraction,
			survivors: out.population.survivorFraction,
			episodes: out.evaluation.episodesPerIndividual,
		}).toMatchObject(expected);
	});

	test("checkTerminationConditions reports each reason at its boundary", () => {
		const ctrl = {
			...createGAControlGenome(),
			termination: {
				rewardThreshold: 10,
				stagnationPatience: 3,
				maxGenerations: 5,
				timeBudgetMs: 1000,
			},
		} as GAControlGenome;
		const base = {
			generation: 0,
			bestFitness: 0,
			stagnation: 0,
			elapsedMs: 0,
			ctrl,
		};
		expect(checkTerminationConditions(base)).toEqual({ shouldStop: false });
		for (const [over, reason] of [
			[{ bestFitness: 10 }, "Reward threshold reached"],
			[{ stagnation: 3 }, "Stagnation patience exceeded"],
			[{ generation: 5 }, "Max generations reached"],
			[{ elapsedMs: 1000 }, "Time budget exceeded"],
		] as const) {
			expect(checkTerminationConditions({ ...base, ...over })).toEqual({
				shouldStop: true,
				reason,
			});
		}
		expect(
			checkTerminationConditions({
				...base,
				bestFitness: 9,
				stagnation: 2,
				generation: 4,
				elapsedMs: 999,
			})
		).toEqual({ shouldStop: false });
	});
});

describe("evaluation-validation", () => {
	const genome = (over: Record<string, unknown> = {}) =>
		anyArgs({
			network: { inputDim: 1, outputDim: 1 },
			rl: { rewardShaping: { clipBounds: { lo: -1, hi: 1 } } },
			...over,
		});
	const windows = (train = 1, validation = 1) =>
		anyArgs({ train: new Array(train), validation: new Array(validation) });

	test("accepts valid inputs", () => {
		expect(() => validateGenomeInputs(genome(), windows())).not.toThrow();
	});

	const dims = (inputDim: number, outputDim: number) => ({
		network: { inputDim, outputDim },
	});
	const clip = (lo: unknown, hi: unknown) => ({
		rl: { rewardShaping: { clipBounds: { lo, hi } } },
	});
	const NUMERIC = "rewardShaping.clipBounds must have numeric lo/hi";

	test.each([
		["inputDim", dims(0, 1), "inputDim must be positive"],
		["outputDim", dims(1, 0), "outputDim must be positive"],
		["lo", clip("x", 1), NUMERIC],
		["hi", clip(1, "x"), NUMERIC],
	])("rejects bad genome (%s)", (_name, over, msg) => {
		expect(() => validateGenomeInputs(genome(over), windows())).toThrow(
			`[Invariant] ${msg}`
		);
	});

	test("rejects empty windows", () => {
		expect(() => validateGenomeInputs(genome(), windows(0, 1))).toThrow(
			"[Invariant] windowSet.train must not be empty"
		);
		expect(() => validateGenomeInputs(genome(), windows(1, 0))).toThrow(
			"[Invariant] windowSet.validation must not be empty"
		);
	});

	test("validateEvalResult rejects non-finite values with the value", () => {
		expect(() =>
			validateEvalResult(anyArgs({ episodePnl: [1, 2], pnlCurve: [0] }))
		).not.toThrow();
		expect(() =>
			validateEvalResult(anyArgs({ episodePnl: [1, Number.NaN], pnlCurve: [] }))
		).toThrow("[Invariant] episode PnL must be finite, got NaN");
		expect(() =>
			validateEvalResult(
				anyArgs({ episodePnl: [], pnlCurve: [Number.POSITIVE_INFINITY] })
			)
		).toThrow("[Invariant] bar PnL must be finite, got Infinity");
	});
});
