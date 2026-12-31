import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { buyAndHoldSharpe } from "@trading-model/model-runtime/replay-metrics";
import { TradingSymbol } from "@trading-model/primitives/primitives";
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
import type { WindowSet } from "../../../src/domain/genetic-algorithm/generation-types";
import { MarketDataBuffer } from "../../../src/domain/market-data-buffer";
import { LastTrainingInfo } from "../../../src/domain/training-state";
import {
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
		(trainer as any)._trainingSymbol = BTC;

		const result = await trainer.train(BTC);

		expect(result.success).toBe(false);
		expect(trainer.isTraining()).toBe(true);
	});

	it("trains with enough data and keeps the best genome", async () => {
		const trainer = build();
		feed();

		const result = await trainer.train(BTC);

		expect(result).toMatchObject({ success: true, symbol: "BTCUSDT" });
		expect(trainer.isTraining()).toBe(false);
		expect(trainer.getCurrentSymbol()).toBe("BTCUSDT");
		expect(trainer.getGeneration()).toBe(5);
		expect(trainer.getBestAgentSummary()?.id).toBe("mock-result");
		const { GeneticAlgorithmRunner } = jest.requireMock<{
			GeneticAlgorithmRunner: jest.Mock<(...args: any[]) => any>;
		}>("../../../src/domain/genetic-algorithm/ga-runner");
		const [opts] = GeneticAlgorithmRunner.mock.calls.at(-1) as any[];
		expect(opts.initialControl.population.size).toBe(SETTINGS.populationSize);
	});

	it("reports the symbol of the session in flight, not the previous one", async () => {
		const trainer = build();
		feed();
		feedCandles(dataBuffer, "ETHUSDT", 130);
		await trainer.train(BTC);
		let during: string | undefined;
		mockRunImpl = async () => {
			during = trainer.getCurrentSymbol();
			return { ...createDefaultGenome("eth"), fitness: 2, generation: 1 };
		};

		await trainer.train(TradingSymbol.of("ETHUSDT"));

		expect(during).toBe("ETHUSDT");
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

	it("trainGroup fails with a clear error when the best genome has no trained weights", async () => {
		const trainer = build();
		feed();

		const result = await trainer.trainGroup([BTC]);

		expect(result).toMatchObject({
			success: false,
			error: { message: "best genome has no trained weights" },
		});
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
		expect(summary!.network.hiddenLayers.length).toBe(2);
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
			count: mockFn().mockResolvedValue(0),
			manifest: mockFn(),
			allocation: mockFn(),
		};
	}

	function publishing(
		publish = mockFn().mockResolvedValue(undefined),
		deps: Partial<TrainerDeps> = {}
	) {
		const models = fakeStore();
		const trainer = build({ models, publisher: { publish }, ...deps });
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

		await expect(trainer.train(BTC)).resolves.toMatchObject({ success: true });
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

	it("stores no rankless model when the attempt rank cannot be read", async () => {
		await useTrainedGenome();
		const { trainer, models, publish } = publishing();
		models.count.mockRejectedValueOnce(new Error("EIO"));

		await trainer.train(BTC);
		expect(models.save).not.toHaveBeenCalled();
		expect(publish).not.toHaveBeenCalled();

		// Next session, store readable: the rank still comes from the last manifest.
		models.latest.mockResolvedValue({ attempt: 57 });
		models.count.mockResolvedValue(20);
		await trainer.train(BTC);
		expect(models.save.mock.calls[0][0]).toMatchObject({ attempt: 58 });
	});

	it.each([
		[0, undefined, 1],
		[20, { admission: { attempt: 500 } }, 501],
		// Rank 57 then a manifest without verdict: the rank is outside `admission`.
		[20, { attempt: 57 }, 58],
	])(
		"ranks attempts above the pruned history (%i held, last %j: %i)",
		async (held, latest, expected) => {
			const store = {
				latest: async () => latest,
				count: async () => held,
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
			attempt: 1,
		});
		expect([...artifact.weights]).toEqual([0.5, -0.25, 1]);
		expect(artifact.normalization.candle.close.count).toBeGreaterThan(0);
	});

	it("stores where the signal inputs were read, for their replay (ADR-0081)", async () => {
		await useTrainedGenome();
		dataBuffer = new MarketDataBuffer({
			maxSize: 500,
			signalKeys: ["BTC:social:pageviews"],
		});
		feed();
		dataBuffer.setSignals(BTC, [], { assetId: "BTC", from: 5 });
		const models = fakeStore();

		await build({ models }).train(BTC);

		expect(models.save.mock.calls[0][0].features.signals).toEqual({
			assetId: "BTC",
			from: 5,
		});
	});

	it("FEATURE_SECTOR_MANAGER also stores and publishes analyst.<symbol> and the manager of its registry sector naming that analyst version (ADR-0076 §7)", async () => {
		await useTrainedGenome();
		const { trainer, models, publish } = publishing(undefined, {
			settings: { ...SETTINGS, sectorManager: true, generations: 1 },
			sectorOf: async () => "crypto.crypto",
		});

		await trainer.train(BTC);

		const [asset, analyst, sector] = models.save.mock.calls.map(
			(call) => call[0]
		);
		expect(sector).toMatchObject({
			symbol: "sector.crypto.crypto",
			role: "sector",
			admission: undefined,
			components: [
				{
					role: "analyst",
					symbol: "analyst.BTCUSDT",
					version: "20261029T101530Z-0123456789ab",
					sha256: "0123456789abcdef",
				},
			],
			bestGenome: {
				network: {
					inputDim: 2 * analyst.bestGenome.network.outputDim,
					outputDim: 2,
				},
			},
		});
		expect(publish).toHaveBeenLastCalledWith(
			"sector.crypto.crypto",
			expect.anything(),
			expect.objectContaining({ role: "sector" })
		);
		expect(asset).toMatchObject({ symbol: "BTCUSDT", role: undefined });
		expect(analyst).toMatchObject({
			symbol: "analyst.BTCUSDT",
			role: "analyst",
			admission: undefined,
			features: { dim: 18 },
		});
		const { analyst: gene, network } = analyst.bestGenome;
		expect(gene.bounds).toHaveLength(network.outputDim - 1);
		expect(publish).toHaveBeenCalledWith(
			"analyst.BTCUSDT",
			expect.anything(),
			expect.objectContaining({ role: "analyst" })
		);
		expect(trainer.getCurrentSymbol()).toBe("BTCUSDT");
	});

	it("FEATURE_SHARED_ENCODERS: each encoder is stored as encoder.<group> and named in the asset model components; flag off adds none (ADR-0076 §7)", async () => {
		const genome = await trainedGenome();
		const layer = genome.network.hiddenLayers[0];
		mockRunImpl = () =>
			Promise.resolve({
				...genome,
				network: {
					...genome.network,
					inputMask: [true, true],
					encoders: {
						"0": { vectorSize: 4, hiddenLayers: [layer] },
						"1": { vectorSize: 4, hiddenLayers: [] },
					},
				},
				trainedWeights: new Float32Array(5000),
			});
		const off = publishing();
		await off.trainer.train(BTC);
		expect(off.models.save.mock.calls.at(-1)?.[0].components).toBeUndefined();

		const on = publishing(undefined, {
			settings: { ...SETTINGS, encoderGenes: true },
		});
		await on.trainer.train(BTC);

		const saved = on.models.save.mock.calls.map((call) => call[0]);
		expect(saved.slice(0, -1).map((item) => item.symbol)).toEqual([
			expect.stringMatching(/^encoder\./),
			expect.stringMatching(/^encoder\./),
		]);
		expect(saved.at(-1).components).toEqual([
			expect.objectContaining({
				role: "encoder",
				version: "20261029T101530Z-0123456789ab",
				sha256: "0123456789abcdef",
			}),
			expect.objectContaining({ role: "encoder" }),
		]);
	});

	it("FEATURE_ALLOCATOR: allocator.default over the managers of 2 sectors, the 6 other models identical to the flag off (ADR-0076 §5)", async () => {
		await useTrainedGenome();
		const run = async (allocator: boolean) => {
			// Both symbols on the same bars: sectors share their timestamps.
			dataBuffer = new MarketDataBuffer({ maxSize: 500 });
			jest.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
			feed();
			feedCandles(dataBuffer, "ETHUSDT", 130);
			jest.restoreAllMocks();
			const { trainer, models } = publishing(undefined, {
				settings: {
					...SETTINGS,
					sectorManager: true,
					allocator,
					generations: 1,
				},
				sectorOf: async (symbol) => `crypto.${symbol}`,
			});
			await trainer.train(BTC);
			await trainer.train(TradingSymbol.of("ETHUSDT"));
			return models.save.mock.calls.map((call) => call[0]);
		};
		const models = (saved: Awaited<ReturnType<typeof run>>) =>
			saved.slice(0, 6).map(({ symbol, bestGenome, trainedWeights }) => ({
				symbol,
				bestGenome,
				trainedWeights,
			}));

		const off = await run(false);
		const on = await run(true);

		expect(off).toHaveLength(6);
		expect(models(on)).toEqual(models(off));
		expect(on.map((item) => item.symbol)).toEqual([
			"BTCUSDT",
			"analyst.BTCUSDT",
			"sector.crypto.BTCUSDT",
			"ETHUSDT",
			"analyst.ETHUSDT",
			"sector.crypto.ETHUSDT",
			"allocator.default",
		]);
		expect(on[6]).toMatchObject({
			role: "allocator",
			components: [
				{ role: "sector", symbol: "sector.crypto.BTCUSDT" },
				{ role: "sector", symbol: "sector.crypto.ETHUSDT" },
			],
			bestGenome: { network: { outputDim: 3 } },
		});
	}, 20_000);

	it("an analyst session failure leaves the trading session a success, its model published (ADR-0017)", async () => {
		await useTrainedGenome();
		let calls = 0;
		const { trainer, models, publish } = publishing(undefined, {
			settings: { ...SETTINGS, sectorManager: true, generations: 1 },
			runner: (...args) =>
				++calls === 1
					? runInProcess(...args)
					: Promise.reject(new Error("worker exited")),
		});

		await expect(trainer.train(BTC)).resolves.toMatchObject({ success: true });

		expect(models.save).toHaveBeenCalledTimes(1);
		expect(publish).toHaveBeenCalledWith(
			"BTCUSDT",
			expect.anything(),
			expect.anything()
		);
	});

	it("exposes the stage, start and best score of the session in flight, then how it ended (issue #5238)", async () => {
		await useTrainedGenome();
		const seen: any[] = [];
		let calls = 0;
		const { trainer } = publishing(undefined, {
			settings: { ...SETTINGS, sectorManager: true, generations: 1 },
			runner: (windowSets, settings, telemetry, signal) => {
				telemetry?.bestFitnessUpdated?.(2.5);
				seen.push(trainer.getProgress());
				return ++calls === 1
					? runInProcess(windowSets, settings, telemetry, signal)
					: Promise.reject(new Error("worker exited"));
			},
		});

		await trainer.train(BTC);

		expect(seen.map((p) => p.stage)).toEqual(["asset", "analyst"]);
		expect(seen[0]).toMatchObject({
			training: true,
			bestScore: 2.5,
			endedAt: null,
		});
		expect(seen[0].startedAt).toEqual(expect.any(String));
		expect(trainer.getProgress()).toMatchObject({
			training: false,
			stage: null,
			bestScore: 2.5,
			endedAt: expect.any(String),
		});
	});

	it("forgets the previous best score when a session starts, and ends a failed session (issue #5238)", async () => {
		const seen: any[] = [];
		const { trainer } = publishing(undefined, {
			runner: async (_w, _s, telemetry) => {
				seen.push(trainer.getProgress().bestScore);
				telemetry?.bestFitnessUpdated?.(3);
				throw new Error("runner failed");
			},
		});

		await trainer.train(BTC);
		await trainer.train(BTC);

		expect(seen).toEqual([null, null]);
		expect(trainer.getProgress()).toMatchObject({
			training: false,
			stage: null,
			bestScore: 3,
			endedAt: expect.any(String),
		});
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

	it("stopTraining ends the session in flight, then stores and publishes its model (ADR-0044)", async () => {
		const genome = await trainedGenome();
		let signal: AbortSignal | undefined;
		const runner: TrainerDeps["runner"] = (_w, _s, _t, received) =>
			new Promise<any>((resolve) => {
				signal = received;
				received?.addEventListener("abort", () =>
					resolve({ bestGenome: genome, bestFitness: 1, generation: 1 })
				);
			});
		const { trainer, models, publish } = publishing(undefined, { runner });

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
				"a model published with another feature layout",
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
		let windows: WindowSet[] = [];
		const { trainer, models } = publishing(undefined, {
			runner: (windowSets, ...rest) => {
				windows = windowSets;
				return runInProcess(windowSets, ...rest);
			},
		});
		models.save.mockResolvedValue({
			version: "v1",
			createdAt: new Date(0).toISOString(),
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
