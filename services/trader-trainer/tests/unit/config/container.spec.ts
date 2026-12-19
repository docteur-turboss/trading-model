import { describe, expect, it, jest } from "@jest/globals";

jest.mock("@trading-model/contracts/logger-registry", () => ({
	...jest.requireActual<object>("@trading-model/contracts/logger-registry"),
	getLogger: () => ({
		info: jest.fn(),
		warn: jest.fn(),
		error: jest.fn(),
		debug: jest.fn(),
	}),
}));

// The container's message bus client reads the environment at import.
jest.mock("../../../src/config/bus-client", () => ({
	busClient: {},
}));

// The real GA in process: the worker thread needs the built service.
jest.mock(
	"../../../src/adapters/outbound/training-worker/worker-training-runner",
	() => ({
		runInWorker: jest.requireActual<{ runInProcess: unknown }>(
			"../../../src/application/training-session"
		).runInProcess,
	})
);

import { TradingSymbol } from "@trading-model/primitives/primitives";
import { createTraderTrainerContainer } from "../../../src/config/container";
import { NETWORK_INPUT_LAYOUT } from "../../../src/domain/agent/agent-state";

describe("createTraderTrainerContainer with FEATURE_SHARED_TRUNK", () => {
	const create = (assets = "") => {
		const start = Date.now() - 1000 * 60_000;
		const candles = Array.from({ length: 1000 }, (_, i) => ({
			timestamp: start + i * 60_000,
			closeTimestamp: start + (i + 1) * 60_000 - 1,
			open: 1,
			high: 1,
			low: 1,
			close: 1,
			volume: 1,
		}));
		return createTraderTrainerContainer(
			{
				FEATURE_SHARED_TRUNK: true,
				TRAINER_SYMBOLS: "BTCUSDT,ETHUSDT",
				TRAINER_ASSETS: assets,
				TRAINER_ASSET_COSTS: {},
				TRAINER_SYMBOL_ASSETS: "",
				PROMOTED_MODELS: "",
				TRAINER_DATA_WINDOW: 1000,
				TRAINER_VALIDATION_SPLIT: 0.2,
				TRAINER_TEST_SPLIT: 0.15,
				TRAINER_WALK_FORWARD_FOLDS: 1,
			} as never,
			{
				loadWindow: async () => candles,
				newestClose: async () => Date.now(),
			} as never,
			{} as never
		);
	};

	it("trains the symbols as one group", async () => {
		const { trainer, trainingLoop, symbols } = create();
		const trainGroup = jest
			.spyOn(trainer, "trainGroup")
			.mockResolvedValue({ success: true } as never);

		trainingLoop.start({ symbols, intervalMs: 60_000, maxDataAgeMs: 120_000 });
		await new Promise((resolve) => setTimeout(resolve, 20));
		await trainingLoop.stop();

		expect(trainGroup).toHaveBeenCalledWith(symbols);
	});

	it("refuses a group mixing daily and intraday symbols", () => {
		expect(() => create("AAPL:equity")).toThrow("cannot mix daily");
	});
});

describe("createTraderTrainerContainer without FEATURE_MARKET_INPUT_GROUPS (ADR-0099)", () => {
	/** The genome a seeded session stores for publication, with `flag` as the env value. */
	const published = async (
		flag: boolean | undefined,
		extra: Record<string, boolean> = {}
	) => {
		const { trainer, dataBuffer, models } = createTraderTrainerContainer(
			{
				FEATURE_MARKET_INPUT_GROUPS: flag,
				FEATURE_INPUT_MASK_GENE: true,
				...extra,
				TRAINER_SYMBOLS: "BTCUSDT",
				TRAINER_ASSETS: "",
				TRAINER_ASSET_COSTS: {},
				TRAINER_SYMBOL_ASSETS: "",
				PROMOTED_MODELS: "",
				TRAINER_DATA_WINDOW: 200,
				TRAINER_VALIDATION_SPLIT: 0.2,
				TRAINER_TEST_SPLIT: 0.15,
				TRAINER_WALK_FORWARD_FOLDS: 1,
				TRAINER_GENERATIONS: 2,
				TRAINER_POPULATION_SIZE: 6,
				TRAINER_TIME_BUDGET_MS: 600_000,
				TRAINER_EPISODES_PER_INDIVIDUAL: 1,
				TRAINER_FITNESS_TYPE: "total_pnl",
				TRAINER_SEED_OFFSET: 3,
				TRAINER_MODEL_DIR: "models-unused",
			} as never,
			{} as never,
			{} as never
		);
		jest.spyOn(models, "list").mockResolvedValue([]);
		const save = jest
			.spyOn(models, "save")
			.mockRejectedValue(new Error("not stored"));
		const symbol = TradingSymbol.of("BTCUSDT");
		for (let i = 0; i < 200; i++) {
			const close = 100 + (i % 9);
			dataBuffer.addCandle(symbol, {
				symbol,
				timestamp: i * 60_000,
				closeTimestamp: (i + 1) * 60_000 - 1,
				open: close,
				high: close + 1,
				low: close - 1,
				close,
				volume: 1 + (i % 3),
			} as never);
		}
		await trainer.train(symbol);
		const { bestGenome } = save.mock.calls[0][0];
		return { ...bestGenome, id: "" };
	};

	it("publishes the same genome, on the base inputs and groups, unset or false", async () => {
		const unset = await published(undefined);

		expect(unset.network.inputDim).toBe(NETWORK_INPUT_LAYOUT.dim);
		expect(unset.network.inputMask).toHaveLength(2);
		expect(await published(false)).toEqual(unset);
	}, 30_000);

	it("adds the book and trade genes only with the market groups", async () => {
		const extra = {
			FEATURE_EVENT_DRIVEN_DECISIONS: true,
			FEATURE_EXTRA_EVENT_DETECTORS: true,
		};

		expect(JSON.stringify(await published(false, extra))).not.toContain(
			"bookImbalance"
		);
		expect(JSON.stringify(await published(true, extra))).toContain(
			"bookImbalance"
		);
	}, 60_000);
});
