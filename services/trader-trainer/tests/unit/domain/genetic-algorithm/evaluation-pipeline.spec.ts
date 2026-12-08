import { describe, expect, it, jest } from "@jest/globals";
import { FeatureVector } from "@trading-model/model-runtime/feature-vector";
import { Price } from "@trading-model/primitives/primitives";
import {
	evaluateFitness,
	evaluateGenomeAllWindows,
	sequentialEval,
} from "../../../../src/domain/genetic-algorithm/evaluation-pipeline";
import type { GaTelemetry } from "../../../../src/domain/genetic-algorithm/ga-telemetry";
import {
	ActivationType,
	FitnessType,
	NormalisationType,
	SelectionType,
} from "../../../../src/domain/genetic-algorithm/genome";
import type { RLBackend } from "../../../../src/domain/genetic-algorithm/rl-backend";
import {
	genomeWithRl,
	marketStep,
	stubBackend,
} from "../../../support/ga-fixtures";
import { GENOME_BASE } from "../../../support/genome-base";

const MINIMAL_GENOME = {
	network: {
		inputDim: 3,
		outputDim: 3,
		hiddenLayers: [],
		normalization: NormalisationType.None,
	},
	...GENOME_BASE,
	gaControl: {
		population: { size: 20, elitismFraction: 0.1, survivorFraction: 0.5 },
		termination: {
			rewardThreshold: Number.POSITIVE_INFINITY,
			stagnationPatience: 10,
			maxGenerations: 10,
			timeBudgetMs: 60000,
		},
		seeding: { envSeed: 1, mutationSeed: 1, networkSeed: 1 },
		evaluation: { episodesPerIndividual: 2 },
		selectionType: SelectionType.Tournament,
		fitnessType: FitnessType.TotalPnl,
		mutationRate: 0.1,
		mutationStd: 0.5,
	},
	fitness: 0,
};

const makeStep = (features: number[]) => marketStep(features);

const TRAIN = [makeStep([0.1, 0.2, 0.3]), makeStep([0.4, 0.5, 0.6])];
const VALIDATION = [makeStep([0.7, 0.8, 0.9])];

const windows = (train = TRAIN, validation = VALIDATION) => [
	{ id: "w1", train, validation },
];

const ramp = (length: number) =>
	Array.from({ length }, (_u, i) => makeStep([i * 0.1, i * 0.1, i * 0.1]));

const factoryOf = (overrides: Partial<RLBackend> = {}) =>
	jest.fn((..._args: any[]) =>
		stubBackend({
			step: jest.fn((..._a: any[]) => ({
				reward: 1,
				action: 0,
				state: new Float32Array(3),
			})),
			...overrides,
		})
	);

const throwing = (error: unknown) =>
	jest.fn((..._args: any[]) => {
		throw error;
	});

const evaluate = (
	genome: unknown = MINIMAL_GENOME,
	windowSets = windows(),
	backendFactory: unknown = factoryOf(),
	telemetry?: GaTelemetry
) =>
	evaluateGenomeAllWindows(
		genome as any,
		windowSets,
		backendFactory as any,
		telemetry
	);

const withRl = (patch: Record<string, unknown>) =>
	genomeWithRl(patch, MINIMAL_GENOME as any);

const makeTelemetry = () => ({
	generationStarted: jest.fn<(...args: any[]) => any>(),
	stagnationUpdated: jest.fn<(...args: any[]) => any>(),
	evaluationFailed: jest.fn<(...args: any[]) => any>(),
	genomeEvaluated: jest.fn<(...args: any[]) => any>(),
});

describe("evaluateGenomeAllWindows", () => {
	it("should replay transitions while training", async () => {
		// nStepReturn is 3: the first transition needs 3 rewards, so 5 bars
		const replay = jest.fn<(...args: any[]) => any>();
		await evaluate(MINIMAL_GENOME, windows(ramp(5)), factoryOf({ replay }));
		expect(replay).toHaveBeenCalled();
	});

	it("keeps the PnL curve of a window too long to spread into push()", async () => {
		const long = Array.from({ length: 150_000 }, () => VALIDATION[0]);
		const result = await evaluate(
			MINIMAL_GENOME,
			windows(TRAIN.slice(0, 1), long)
		);
		expect(result.meta.pnlCurve?.length).toBeGreaterThan(100_000);
	});

	it("should handle empty window sets gracefully", async () => {
		const result = await evaluate(MINIMAL_GENOME, []);
		expect(result.updatedGenome).toEqual(MINIMAL_GENOME);
		expect(result.meta.episodesRun).toBe(1);
	});

	it("should handle frameSkip > 1", async () => {
		const backendFactory = factoryOf();
		await evaluate(
			withRl({ horizon: { frameSkip: 3, maxEpisodeLength: 10 } }),
			windows(ramp(10), ramp(5)),
			backendFactory
		);
		// one decision every 3 bars: train bars 0,3,6,9 (4), then validation
		// bars 0,3 (2) for each of the 2 evaluation episodes, on one backend
		const stepCalls = backendFactory.mock.results.map(
			(r) => ((r.value as RLBackend).step as jest.Mock).mock.calls.length
		);
		expect(stepCalls).toEqual([4, 4]);
	});

	it.each([
		["clip and normalize", { clip: true, normalize: true }],
		["sparse", { clip: true, sparse: true }],
	])("should apply reward shaping: %s", async (_name, rewardShaping) => {
		const result = await evaluate(withRl({ rewardShaping }));
		expect(result.updatedGenome.trainedWeights).toEqual(
			new Float32Array([0.1, 0.2])
		);
		expect(result.meta.rawScores.length).toBeGreaterThan(0);
	});

	it("should handle genome with hidden layers for complexity estimation", async () => {
		const result = await evaluate({
			...MINIMAL_GENOME,
			network: {
				...MINIMAL_GENOME.network,
				hiddenLayers: [
					{ neurons: 10, activation: ActivationType.Relu },
					{ neurons: 5, activation: ActivationType.Sigmoid },
				],
			},
		});
		expect(result.objectives.negFlops).toBeLessThan(0);
	});

	it("should store nothing from a single training bar (no price follows it)", async () => {
		const replay = jest.fn<(...args: any[]) => any>();
		const result = await evaluate(
			MINIMAL_GENOME,
			windows(TRAIN.slice(0, 1)),
			factoryOf({ replay })
		);
		expect(result.updatedGenome.trainedWeights).toEqual(
			new Float32Array([0.1, 0.2])
		);
		expect(replay).not.toHaveBeenCalled();
	});

	it("should throw invariant error when inputDim is invalid", () => {
		const badGenome = {
			...MINIMAL_GENOME,
			network: { ...MINIMAL_GENOME.network, inputDim: 0 },
		};
		expect(() => evaluate(badGenome)).toThrow(
			"[Invariant] inputDim must be positive"
		);
	});
});

describe("sequentialEval", () => {
	it.each([[[1, 2, 3, 4, 5]], [[]]])(
		"should process all items in order: %j",
		async (items: number[]) => {
			const fn = jest.fn(async (x: number) => x * 2);
			const results = await sequentialEval(items, fn);
			expect(results).toEqual(items.map((x) => x * 2));
			expect(fn).toHaveBeenCalledTimes(items.length);
		}
	);

	it("yields to the event loop between items", async () => {
		let ticked = false;
		setImmediate(() => {
			ticked = true;
		});
		const seen: boolean[] = [];
		await sequentialEval([1, 2], async () => {
			seen.push(ticked);
		});
		expect(seen).toEqual([false, true]);
	});

	it("stops between two items once the budget is spent, after at least one", async () => {
		const fn = jest.fn(async (x: number) => x);
		const results = await sequentialEval([1, 2, 3], fn, () => true);
		expect(results).toEqual([1]);
		const calls = { n: 0 };
		const mid = await sequentialEval([1, 2, 3], fn, () => ++calls.n > 1);
		expect(mid).toEqual([1, 2]);
	});
});

describe("evaluateGenomeAllWindows — failure reporting", () => {
	it("should report a failed evaluation to the telemetry and penalise the genome", async () => {
		const telemetry = makeTelemetry();
		const result = await evaluate(
			MINIMAL_GENOME,
			windows(),
			throwing(new Error("backend exploded")),
			telemetry
		);

		expect(telemetry.evaluationFailed).toHaveBeenCalledWith("backend exploded");
		expect(result.objectives.avgPnl).toBeLessThan(-1e8);
	});

	it("reports the duration of each genome evaluation", async () => {
		const telemetry = makeTelemetry();
		await evaluateFitness({
			population: [MINIMAL_GENOME as any, MINIMAL_GENOME as any],
			windowSets: windows(),
			backendFactory: throwing(new Error("backend exploded")) as any,
			telemetry,
		});
		expect(telemetry.genomeEvaluated).toHaveBeenCalledTimes(2);
		expect(telemetry.genomeEvaluated.mock.calls[0][0]).toBeGreaterThanOrEqual(
			0
		);
	});

	it("should tolerate a failure without telemetry and a non-Error throw", async () => {
		const result = await evaluate(
			MINIMAL_GENOME,
			windows(),
			throwing("not an error")
		);

		expect(result.objectives.avgPnl).toBeLessThan(-1e8);
	});
});

describe("test segment isolation (issue #885)", () => {
	it("never reads a test step while training or scoring a genome", async () => {
		const reads = jest.fn();
		const poisoned = [
			{
				get features() {
					reads();
					return FeatureVector.fromFloat32Array(new Float32Array(3));
				},
				get price() {
					reads();
					return Price.of(100);
				},
			},
		];
		await evaluateFitness({
			population: [MINIMAL_GENOME as any],
			windowSets: [{ ...windows(ramp(5))[0], test: poisoned }],
			backendFactory: factoryOf() as any,
		});
		expect(reads).not.toHaveBeenCalled();
	});
});
