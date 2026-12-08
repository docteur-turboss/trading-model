import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { CandleInterval } from "@trading-model/contracts/market-data.types";
import {
	DataSource,
	TradingSymbol,
} from "@trading-model/primitives/primitives";

const MOCK_CRON_SCHEDULE = jest.fn<(...args: any[]) => any>();
jest.mock("node-cron", () => ({
	schedule: MOCK_CRON_SCHEDULE,
}));

const MOCK_LIMIT = jest.fn((fn: (...args: unknown[]) => unknown) => fn());
jest.mock("p-limit", () => {
	const pLimit = jest.fn((..._args: any[]) => MOCK_LIMIT);
	return pLimit;
});

jest.mock("@trading-model/runtime-http/logger", () => ({
	logger: {
		info: jest.fn<(...args: any[]) => any>(),
		warn: jest.fn<(...args: any[]) => any>(),
		error: jest.fn<(...args: any[]) => any>(),
		debug: jest.fn<(...args: any[]) => any>(),
	},
}));

const MOCK_FETCH_SNAPSHOT = jest.fn<(...args: any[]) => any>();
const MOCK_PERSIST = jest.fn<(...args: any[]) => any>();

jest.mock("@trading-model/contracts/logger-registry", () => ({
	getLogger: () =>
		(
			jest.requireMock("@trading-model/runtime-http/logger") as {
				logger: unknown;
			}
		).logger,
	setLogger: () => {},
}));

import { logger } from "@trading-model/runtime-http/logger";
import { ScrapeCronOrchestrator } from "../../../../../src/adapters/inbound/cron/scrape.cron";

const MOCK_LOGGER = jest.mocked(logger);
const DEPS = {
	source: { id: DataSource.Binance, fetchSnapshot: MOCK_FETCH_SNAPSHOT },
	persist: MOCK_PERSIST,
	lastCandle: async () => undefined,
};

const GET_CRON_HANDLER = (): ((...args: unknown[]) => Promise<unknown>) =>
	MOCK_CRON_SCHEDULE.mock.calls[0][1] as (
		...args: unknown[]
	) => Promise<unknown>;

const BTC = TradingSymbol.of("BTCUSDT");
const ETH = TradingSymbol.of("ETHUSDT");

describe("ScrapeCronOrchestrator", () => {
	const defaultConfig = {
		schedule: "*/1 * * * *",
		symbols: [BTC, ETH],
		deps: DEPS,
	};

	beforeEach(() => {
		jest.clearAllMocks();
		MOCK_FETCH_SNAPSHOT.mockResolvedValue({ fetchedAt: Date.now() });
	});

	describe("constructor", () => {
		// the default is min(8, symbols), whatever the host cores
		it.each([
			["default concurrency capped at 2 symbols", {}, 2],
			["default concurrency capped at 1 symbol", { symbols: [BTC] }, 1],
			[
				"default concurrency capped at 8",
				{
					symbols: Array.from({ length: 20 }, (_, i) =>
						TradingSymbol.of(`S${i}USDT`)
					),
				},
				8,
			],
		])(
			"should limit a cycle with the %s",
			async (_name, overrides, expected) => {
				new ScrapeCronOrchestrator({ ...defaultConfig, ...overrides }).start();

				await GET_CRON_HANDLER()();

				expect(jest.requireMock("p-limit")).toHaveBeenCalledWith(expected);
			}
		);
	});

	describe("start", () => {
		let orchestrator: ScrapeCronOrchestrator;
		let cronHandler: () => Promise<unknown>;
		beforeEach(() => {
			orchestrator = new ScrapeCronOrchestrator(defaultConfig);
			orchestrator.start();
			cronHandler = GET_CRON_HANDLER();
		});

		it("should schedule cron with provided schedule", () => {
			expect(MOCK_CRON_SCHEDULE).toHaveBeenCalledWith(
				"*/1 * * * *",
				expect.any(Function),
				{ timezone: "Etc/UTC" }
			);
		});

		it("should run a cycle on each tick, on the 1m interval", async () => {
			await cronHandler();
			expect(MOCK_FETCH_SNAPSHOT).toHaveBeenCalledWith(
				expect.objectContaining({ interval: CandleInterval.Min1 })
			);
			expect(MOCK_PERSIST).toHaveBeenCalledTimes(2);

			await cronHandler();
			expect(MOCK_LOGGER.warn).not.toHaveBeenCalled();
			expect(MOCK_FETCH_SNAPSHOT).toHaveBeenCalledTimes(4);
		});

		it("should skip execution if already running", async () => {
			const run1 = cronHandler();
			await cronHandler();
			await run1;

			expect(MOCK_LOGGER.warn).toHaveBeenCalledWith(
				"Previous execution still running"
			);
		});

		it.each([new Error("Worker failed"), "String error"])(
			"should resolve and log when a scrape fails with %s",
			async (error) => {
				MOCK_FETCH_SNAPSHOT.mockRejectedValue(error as never);

				await expect(cronHandler()).resolves.toBeUndefined();
				expect(MOCK_LOGGER.error).toHaveBeenCalledWith("Symbol scrape failed", {
					context: { source: DataSource.Binance, symbol: BTC },
					error,
				});
			}
		);
	});

	describe("stop", () => {
		it("should stop the cron", async () => {
			const task = { stop: jest.fn<(...args: any[]) => any>() };
			MOCK_CRON_SCHEDULE.mockReturnValue(task);
			const orchestrator = new ScrapeCronOrchestrator({
				...defaultConfig,
				symbols: [BTC],
			});
			orchestrator.start();

			await orchestrator.stop();

			expect(task.stop).toHaveBeenCalled();
		});

		it("should fetch nothing more once stopped during a cycle", async () => {
			MOCK_CRON_SCHEDULE.mockReturnValue({ stop: jest.fn() });
			const orchestrator = new ScrapeCronOrchestrator(defaultConfig);
			orchestrator.start();

			const cycle = GET_CRON_HANDLER()();
			await orchestrator.stop();
			await cycle;

			expect(MOCK_FETCH_SNAPSHOT).not.toHaveBeenCalled();
		});

		it("should resolve when the cron was never started", async () => {
			await expect(
				new ScrapeCronOrchestrator(defaultConfig).stop()
			).resolves.toBeUndefined();
		});
	});
});
