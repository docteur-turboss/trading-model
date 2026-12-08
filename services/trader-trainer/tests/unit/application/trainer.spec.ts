import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { EpisodeScores } from "@trading-model/model-runtime/episode-scores";
import { buyAndHoldSharpe } from "@trading-model/model-runtime/replay-metrics";
import type { PositiveInt, Ratio } from "@trading-model/primitives/primitives";
import {
	DurationMs,
	TradingSymbol,
} from "@trading-model/primitives/primitives";
import { nextAttempt } from "../../../src/application/model-artifact-service";
import type { TrainerDeps } from "../../../src/application/trainer";
import { runInProcess } from "../../../src/application/training-session";
import {
	FEATURE_DRIFT_SCORE,
	MODEL_BELOW_BUY_AND_HOLD_STREAK,
	MODEL_BUY_AND_HOLD_SHARPE,
	MODEL_MAX_DRAWDOWN,
	MODEL_RETURN,
	MODEL_SHARPE,
} from "../../../src/config/metrics";
import { NETWORK_INPUT_LAYOUT } from "../../../src/domain/agent/agent-state";
import { createDefaultGenome } from "../../../src/domain/genetic-algorithm/factory";
import type { WindowSet } from "../../../src/domain/genetic-algorithm/ga-runner";
import { MarketDataBuffer } from "../../../src/domain/market-data-buffer";
import { LastTrainingInfo } from "../../../src/domain/training-state";
import {
	makeBestGenomeNoMeta,
	makeMinimalBestGenome,
	makeMinimalFitnessMeta,
} from "../../fixtures/genome.fixture";
import { feedCandles } from "../../fixtures/market-data.fixture";
import { makeTrainer } from "../../fixtures/trainer-deps.fixture";
import { SETTINGS } from "../../support/app-fixtures";

let mockRunImpl: () => Promise<any>;

// The mocked GA returns a stub genome: the final test evaluation cannot run it.
jest.mock("../../../src/domain/genetic-algorithm/evaluation-phase", () => ({
	evalPhase: () => ({ episodePnl: [1, 2], pnlCurve: [0.5, -0.25, 1] }),
}));

jest.mock("../../../src/domain/genetic-algorithm/ga-runner", () => ({
	GeneticAlgorithmRunner: jest
		.fn<(...args: any[]) => any>()
		.mockImplementation((opts: any) => ({
			run: () => {
				opts.onGeneration?.({
					generation: 1,
					bestFitness: 1.5,
					avgFitness: 1.0,
					archive: [{}],
					stagnation: 0,
					elapsedMs: 1000,
				});
				return mockRunImpl();
			},
			processor: { generation: 5 },
		})),
	makeTradingAgentBackend: jest.fn<(...args: any[]) => any>(),
}));

const BTC = TradingSymbol.of("BTCUSDT");
let dataBuffer: MarketDataBuffer;

const build = (deps: Partial<TrainerDeps> = {}) =>
	makeTrainer(dataBuffer, deps);
const mockFn = () => jest.fn<(...args: any[]) => any>();
const feed = (count = 130) => feedCandles(dataBuffer, "BTCUSDT", count);

beforeEach(() => {
	dataBuffer = new MarketDataBuffer({ maxSize: 500 });
	mockRunImpl = async () => ({
		...createDefaultGenome("mock-result"),
		fitness: 2,
		generation: 1,
	});
});

describe("Trainer", () => {
	it("starts idle, without any agent", () => {
		const trainer = build();

		expect(trainer.getBestAgentSummary()).toBeNull();
		expect(trainer.isTraining()).toBe(false);
		expect(trainer.getGeneration()).toBe(0);
		expect(trainer.getCurrentSymbol()).toBe("");
	});

	// 11: the train split has fewer than 10 steps after the validation split.
	it.each([5, 11])("refuses to train on %i candles", async (count) => {
		const trainer = build();
		feed(count);

		const result = await trainer.train(BTC);

		expect(result.success).toBe(false);
		expect(trainer.isTraining()).toBe(false);
		expect(trainer.getBestAgentSummary()).toBeNull();
	});

	it("should return failure result if already training", async () => {
		const trainer = build();
		feed();
		(trainer as any)._status = "training";

		const result = await trainer.train(BTC);

		expect(result.success).toBe(false);
		expect(trainer.isTraining()).toBe(true);
	});

	it("trains with enough data and keeps the best genome", async () => {
		const trainer = build();
		feed();

		const result = await trainer.train(BTC);

		expect(result).toMatchObject({ success: true, symbol: "BTCUSDT" });
		expect(result).toHaveProperty("bestGenome");
		expect(trainer.isTraining()).toBe(false);
		expect(trainer.getCurrentSymbol()).toBe("BTCUSDT");
		expect(trainer.getGeneration()).toBe(5);
		expect(trainer.getBestAgentSummary()?.id).toBe("mock-result");
	});

	it("should return failure result with error details when training throws", async () => {
		mockRunImpl = () => Promise.reject(new Error("training error"));
		const trainer = build();
		feed();

		const result = await trainer.train(BTC);

		expect(result).toMatchObject({
			success: false,
			symbol: "BTCUSDT",
			error: { message: "training error" },
		});
		expect(trainer.isTraining()).toBe(false);
	});

	it("should handle null fitness in training result", async () => {
		mockRunImpl = async () => createDefaultGenome("no-fitness");
		const trainer = build();
		feed();

		const result = await trainer.train(BTC);

		expect(result.success).toBe(true);
		expect(trainer.isTraining()).toBe(false);
	});

	function summaryWith(
		bestGenome: unknown,
		bestFitness: number,
		bestFitnessMeta?: unknown
	) {
		const trainer = build();
		(trainer as any)._lastInfo = new LastTrainingInfo({
			symbol: "BTCUSDT",
			bestGenome,
			bestFitness,
			bestFitnessMeta,
			generation: 5,
		} as never);
		return trainer.getBestAgentSummary();
	}

	it("should return correct summary when bestGenome has fitnessMeta", () => {
		const summary = summaryWith(
			makeMinimalBestGenome(),
			1.5,
			makeMinimalFitnessMeta()
		);

		expect(summary).toMatchObject({
			id: "test-best",
			generation: 5,
			fitness: 1.5,
			gaControl: { populationSize: 20 },
			network: { inputDim: 19, outputDim: 3 },
		});
		expect(summary!.sharpe).toBeGreaterThan(0);
		expect(summary!.avgPnl).toBeGreaterThan(0);
		expect(summary!.network.hiddenLayers.length).toBe(2);
	});

	it("should return zero fitness, sharpe and avgPnl without fitness nor fitnessMeta", () => {
		expect(summaryWith(makeBestGenomeNoMeta(), 0)).toMatchObject({
			fitness: 0,
			sharpe: 0,
			avgPnl: 0,
		});
	});

	it("should handle genome with fitnessMeta containing rawScores", () => {
		const summary = summaryWith(
			createDefaultGenome("test", 3 as PositiveInt),
			0.5,
			{
				episodesRun: 5 as PositiveInt,
				computeMs: DurationMs.of(2000),
				efficiencyScore: 1.0 as Ratio,
				variance: 0.05,
				rawScores: new EpisodeScores([1]),
			}
		);

		expect(summary!.avgPnl).toBe(1);
	});

	it("should hand the GA telemetry and the settings to the training session", async () => {
		const telemetry = {
			generationStarted: mockFn(),
			stagnationUpdated: mockFn(),
			evaluationFailed: mockFn(),
			genomeEvaluated: mockFn(),
		};
		feed();

		await build({ telemetry }).train(BTC);

		const { GeneticAlgorithmRunner } = jest.requireMock(
			"../../../src/domain/genetic-algorithm/ga-runner"
		) as { GeneticAlgorithmRunner: jest.Mock<(...args: any[]) => any> };
		const opts = GeneticAlgorithmRunner.mock.calls.at(-1)?.[0] as any;
		expect(opts.telemetry).toBe(telemetry);
		expect(opts.initialControl.population.size).toBe(SETTINGS.populationSize);
	});
});

describe("model artifacts (ADR-0022)", () => {
	beforeEach(() => feed());

	/** The best genome of a default run, with trained weights added. */
	async function trainedGenome(): Promise<any> {
		const result = await build().train(BTC);
		if (!result.success) {
			throw new Error("probe training failed");
		}
		return {
			...result.bestGenome,
			trainedWeights: new Float32Array([0.5, -0.25, 1]),
		};
	}

	/** Makes the next trainings return a genome with trained weights. */
	async function useTrainedGenome(): Promise<any> {
		const genome = await trainedGenome();
		mockRunImpl = () => Promise.resolve(genome);
		return genome;
	}

	function fakeStore() {
		return {
			save: mockFn().mockResolvedValue({
				version: "20261029T101530Z-0123456789ab",
				sha256: "0123456789abcdef",
			}),
			latest: mockFn(),
			list: mockFn().mockResolvedValue([]),
			manifest: mockFn(),
			weights: mockFn(),
		};
	}

	function publishing(publish = mockFn().mockResolvedValue(undefined)) {
		const models = fakeStore();
		const trainer = build({ models, publisher: { publish } });
		return { trainer, models, publish };
	}

	it("publishes the stored version and sha256 after a successful training", async () => {
		await useTrainedGenome();
		const { trainer, publish } = publishing();

		const result = await trainer.train(BTC);

		expect(result.success).toBe(true);
		expect(publish).toHaveBeenCalledWith(
			"BTCUSDT",
			expect.objectContaining({ id: expect.any(String) }),
			{
				version: "20261029T101530Z-0123456789ab",
				sha256: "0123456789abcdef",
				// Prices rise by 1 every bar: buy and hold's floored Sharpe wins.
				admissible: false,
			}
		);
	});

	it("republishes a model whose publication failed, with the same version and hash (issue #1739)", async () => {
		await useTrainedGenome();
		const { trainer, publish } = publishing(
			mockFn()
				.mockRejectedValueOnce(new Error("503"))
				.mockResolvedValue(undefined)
		);

		await trainer.train(BTC);
		await trainer.republishPending();
		await trainer.republishPending();

		expect(publish).toHaveBeenCalledTimes(2);
		expect(publish.mock.calls[1]).toEqual(publish.mock.calls[0]);
	});

	it("keeps the newest model pending when a slower publication of an older one fails (issue #1739)", async () => {
		await useTrainedGenome();
		let failV1!: (err: Error) => void;
		const slowV1Retry = () =>
			new Promise((_, reject) => {
				failV1 = reject;
			});
		const { trainer, models, publish } = publishing(
			mockFn()
				.mockRejectedValueOnce(new Error("503")) // v1 at train
				.mockImplementationOnce(slowV1Retry)
				.mockRejectedValueOnce(new Error("503")) // v2 at train
				.mockResolvedValue(undefined)
		);
		models.save
			.mockResolvedValueOnce({ version: "v1", sha256: "a" })
			.mockResolvedValue({ version: "v2", sha256: "b" });

		await trainer.train(BTC);
		const slowRetry = trainer.republishPending();
		await trainer.train(BTC);
		failV1(new Error("timeout"));
		await slowRetry;
		await trainer.republishPending();

		expect(publish.mock.calls[3][2]).toMatchObject({ version: "v2" });
		expect(publish).toHaveBeenCalledTimes(4);
	});

	it("still stores the model when the attempt rank cannot be read", async () => {
		await useTrainedGenome();
		const { trainer, models } = publishing();
		models.list.mockRejectedValue(new Error("EIO"));

		await trainer.train(BTC);

		expect(models.save).toHaveBeenCalledTimes(1);
	});

	it.each([
		[0, undefined, 1],
		[1, 1, 2],
		[20, 500, 501],
	])(
		"ranks attempts above the pruned history (%i held, last %s: %i)",
		async (held, recorded, expected) => {
			const store = {
				latest: async () =>
					recorded ? { admission: { attempt: recorded } } : undefined,
				list: async () => new Array(held).fill({}),
			};

			expect(await nextAttempt(store as any, "BTCUSDT")).toBe(expected);
		}
	);

	it("publishes nothing, yet succeeds, when the artifact cannot be written", async () => {
		await useTrainedGenome();
		const { trainer, models, publish } = publishing();
		models.save.mockRejectedValue(new Error("EACCES: permission denied"));

		const result = await trainer.train(BTC);

		expect(result.success).toBe(true);
		expect(trainer.getBestAgentSummary()).not.toBeNull();
		expect(publish).not.toHaveBeenCalled();
	});

	it("neither stores nor publishes a best genome without trained weights", async () => {
		const { trainer, models, publish } = publishing();

		const result = await trainer.train(BTC);

		expect(result.success).toBe(true);
		expect(models.save).not.toHaveBeenCalled();
		expect(publish).not.toHaveBeenCalled();
	});

	it.each([new Error("bus down"), "nope"])(
		"keeps the training successful when publication rejects with %s",
		async (reason) => {
			await useTrainedGenome();
			const { trainer } = publishing(mockFn().mockRejectedValue(reason));

			await expect(trainer.train(BTC)).resolves.toMatchObject({
				success: true,
			});
		}
	);

	it("stores the best agent with its weights, feature layout and normalization", async () => {
		const genome = await useTrainedGenome();
		const models = fakeStore();
		const trainer = build({ models, instanceId: "trader-trainer-2" });

		const result = await trainer.train(BTC);

		expect(result.success).toBe(true);
		expect(models.save).toHaveBeenCalledTimes(1);
		const artifact = models.save.mock.calls[0][0];
		expect(artifact).toMatchObject({
			symbol: "BTCUSDT",
			instanceId: "trader-trainer-2",
			features: {
				dim: 19,
				fields: expect.arrayContaining(["CandleClose", "AgentExposure"]),
			},
			summary: { id: genome.id },
			normalization: { candle: { close: { count: expect.any(Number) } } },
		});
		expect([...artifact.weights]).toEqual([0.5, -0.25, 1]);
		expect(artifact.normalization.candle.close.count).toBeGreaterThan(0);
	});

	it("stores the replay window: first candle open, first test step, last candle close (ADR-0079)", async () => {
		await useTrainedGenome();
		const models = fakeStore();

		await build({ models }).train(BTC);

		const candles = dataBuffer.getSymbolState(BTC)?.candles ?? [];
		const test = dataBuffer.getAllWindows(BTC)!.at(-1)!.test!;
		const { window } = models.save.mock.calls[0][0];
		expect(window).toEqual({
			from: candles[0].timestamp,
			testFrom: test[0].timestamp,
			to: candles[candles.length - 1].closeTimestamp,
		});
		// The test segment is the newest part of the window, and opens after `from`.
		expect(window.testFrom).toBeGreaterThan(window.from);
		expect(window.testFrom).toBeLessThan(window.to);
	});

	it("a candle arriving after the split does not move the stored replay window", async () => {
		const genome = await trainedGenome();
		const models = fakeStore();
		const before = dataBuffer.getSymbolState(BTC)!.candles.at(-1)!;
		mockRunImpl = () => {
			dataBuffer.addCandle(BTC, {
				...before,
				timestamp: before.closeTimestamp,
				closeTimestamp: before.closeTimestamp + 60000,
			} as typeof before);
			return Promise.resolve(genome);
		};

		await build({ models }).train(BTC);

		expect(models.save.mock.calls[0][0].window.to).toBe(before.closeTimestamp);
	});

	it("stopTraining ends the session in flight, then stores and publishes its model (ADR-0058)", async () => {
		const genome = await trainedGenome();
		const models = fakeStore();
		const publish = mockFn().mockResolvedValue(undefined);
		let signal: AbortSignal | undefined;
		const runner: TrainerDeps["runner"] = (_w, _s, _t, received) =>
			new Promise<any>((resolve) => {
				signal = received;
				received?.addEventListener("abort", () =>
					resolve({ bestGenome: genome, bestFitness: 1, generation: 1 })
				);
			});
		const trainer = build({ models, publisher: { publish }, runner });

		const training = trainer.train(BTC);
		expect(trainer.isTraining()).toBe(true);
		await trainer.stopTraining();

		expect(signal?.aborted).toBe(true);
		expect(models.save).toHaveBeenCalledTimes(1);
		expect(publish).toHaveBeenCalledTimes(1);
		expect(trainer.isTraining()).toBe(false);
		await expect(training).resolves.toMatchObject({ success: true });
	});

	it("stopTraining resolves at once when no session runs", async () => {
		await expect(build().stopTraining()).resolves.toBeUndefined();
	});

	describe("rehydrate", () => {
		async function storedManifest() {
			const { trainedWeights: _w, ...genome } = await trainedGenome();
			return {
				version: "v1",
				weights: { sha256: "abcd" },
				features: NETWORK_INPUT_LAYOUT,
				genome: JSON.parse(JSON.stringify(genome)),
				metrics: {
					generation: 3,
					fitness: 1.5,
					sharpe: 0.9,
					avgPnl: 2,
					maxDrawdown: 4,
					evaluatedOn: "test",
				},
			};
		}

		it("publishes the rehydrated model once, only when the leader asks (issue #1739)", async () => {
			const { trainer, models, publish } = publishing();
			models.latest.mockResolvedValue(await storedManifest());

			await trainer.rehydrate([BTC]);
			expect(publish).not.toHaveBeenCalled();
			await trainer.republishPending();
			await trainer.republishPending();

			expect(publish).toHaveBeenCalledTimes(1);
			expect(publish).toHaveBeenCalledWith("BTCUSDT", expect.anything(), {
				version: "v1",
				sha256: "abcd",
				admissible: false,
			});
		});

		it("serves the newest manifest summary, then a training replaces it", async () => {
			const genome = await useTrainedGenome();
			const { trainer, models } = publishing();
			models.latest.mockResolvedValue(await storedManifest());
			const summary = () =>
				trainer.getSnapshotForSymbol(BTC)?.buildBestAgentSummary();

			await trainer.rehydrate([BTC]);

			expect(summary()).toMatchObject({ fitness: 1.5, generation: 3 });
			expect(trainer.getBestAgentSummary()?.fitness).toBe(1.5);

			await trainer.train(BTC);
			expect(summary()?.id).toBe(genome.id);
		});

		it.each([
			[
				"a model published with another feature layout (ADR-0078)",
				async () => ({
					...(await storedManifest()),
					features: { dim: 33, fields: [] },
				}),
			],
			["a symbol without manifest", async () => undefined],
			["an unreadable manifest", () => Promise.reject(new Error("EIO"))],
		])("leaves no snapshot for %s", async (_case, latest) => {
			const { trainer, models } = publishing();
			models.latest.mockImplementation(latest);

			await expect(trainer.rehydrate([BTC])).resolves.toBeUndefined();

			expect(trainer.getSnapshotForSymbol(BTC)).toBeUndefined();
			expect(trainer.getBestAgentSummary()).toBeNull();
		});
	});

	it("exports the stored model's metrics next to buy and hold, then the drift of the next session (issue #884)", async () => {
		const value = async (gauge: any, labels: Record<string, string>) =>
			(await gauge.get()).values.find((entry: any) =>
				Object.entries(labels).every(([key, val]) => entry.labels[key] === val)
			)?.value;
		await useTrainedGenome();
		const models = fakeStore();
		models.save.mockResolvedValue({
			version: "v1",
			createdAt: new Date(0).toISOString(),
		});
		let windows: WindowSet[] = [];
		const trainer = build({
			models,
			runner: (windowSets, ...rest) => {
				windows = windowSets;
				return runInProcess(windowSets, ...rest);
			},
		});
		// Swings growing with time: validation and test bars differ in Sharpe.
		feedCandles(dataBuffer, "BTCUSDT", 130, (i) => i + ((i % 2) * i) / 10);

		await trainer.train(BTC);

		const summary = trainer.getBestAgentSummary();
		expect(summary?.evaluatedOn).toBe("test");
		const labels = { symbol: "BTCUSDT", segment: "test" };
		expect(await value(MODEL_SHARPE, labels)).toBe(summary?.sharpe);
		expect(await value(MODEL_RETURN, labels)).toBe(summary?.avgPnl);
		expect(await value(MODEL_MAX_DRAWDOWN, labels)).toBe(summary?.maxDrawdown);
		const baseline = await value(MODEL_BUY_AND_HOLD_SHARPE, labels);
		// Buy and hold reads the test bars, never the validation ones.
		expect(baseline).toBe(
			buyAndHoldSharpe([windows[windows.length - 1].test ?? []])
		);
		expect(baseline).not.toBeCloseTo(
			buyAndHoldSharpe(windows.map((ws) => ws.validation))
		);
		// The test segment is under MIN_ADMISSION_TEST_BARS: no verdict (ADR-0069).
		expect(models.save.mock.calls[0][0].admission).toBeUndefined();
		expect(
			await value(MODEL_BELOW_BUY_AND_HOLD_STREAK, { symbol: "BTCUSDT" })
		).toBe(Number(summary?.sharpe) < Number(baseline) ? 1 : 0);

		// The next session compares the buffer with the stored normalization.
		await trainer.train(BTC);
		expect(await value(FEATURE_DRIFT_SCORE, { symbol: "BTCUSDT" })).toBe(0);
	});
});
