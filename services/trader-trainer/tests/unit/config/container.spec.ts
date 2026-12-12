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
jest.mock("../../../src/config/message-manager", () => ({
	busClient: {},
}));

import { createTraderTrainerContainer } from "../../../src/config/container";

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
			{ loadWindow: async () => candles } as never,
			{} as never
		);
	};

	it("trains the symbols as one group", async () => {
		const { trainer, trainingLoop, symbols } = create();
		const trainGroup = jest
			.spyOn(trainer, "trainGroup")
			.mockResolvedValue({ success: true } as never);

		trainingLoop.start({ symbols, intervalMs: 60_000, maxDataAgeMs: 120_000 });
		await new Promise((resolve) => setImmediate(resolve));
		await trainingLoop.stop();

		expect(trainGroup).toHaveBeenCalledWith(symbols);
	});

	it("refuses a group mixing daily and intraday symbols", () => {
		expect(() => create("AAPL:equity")).toThrow("cannot mix daily");
	});
});
