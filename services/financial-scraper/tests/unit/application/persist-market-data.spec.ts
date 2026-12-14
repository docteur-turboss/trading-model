import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { CandleInterval } from "@trading-model/contracts/market-data.types";
import { createMarketDataPersister } from "../../../src/application/persist-market-data";
import { CANDLES_PERSISTED_TOTAL } from "../../../src/config/metrics";

const insertCandles = jest.fn<(...args: any[]) => any>();
const insertTradeBars = jest.fn<(...args: any[]) => any>();
const persister = createMarketDataPersister({
	insertCandles,
	insertOrderBook: jest.fn<(...args: any[]) => any>(),
	insertTicker: jest.fn<(...args: any[]) => any>(),
	insertTradeBars,
});

const candle = (symbol = "BTCUSDT") => ({
	symbol,
	interval: CandleInterval.Min1,
});
const FULL = {
	candles: [candle()],
	orderBook: { symbol: "BTCUSDT" },
	ticker24h: [{ symbol: "BTCUSDT" }],
};
const persist = (payload: object) =>
	persister.persist({ fetchedAt: Date.now(), ...payload } as any);

describe("MarketDataPersister", () => {
	beforeEach(() => {
		jest.clearAllMocks();
		CANDLES_PERSISTED_TOTAL.reset();
	});

	// Issue #598: SymbolMarketDataStale reads the candles persisted per symbol.
	it("should count persisted candles per symbol", async () => {
		await persist({
			candles: [candle(), candle(), candle("ETHUSDT")],
		});

		const values = (await CANDLES_PERSISTED_TOTAL.get()).values;
		const count = (symbol: string) =>
			values.find((v) => v.labels.symbol === symbol)?.value;
		expect(count("BTCUSDT")).toBe(2);
		expect(count("ETHUSDT")).toBe(1);
	});

	it("persists the trade bars, and nothing for an empty list", async () => {
		const bars = [{ symbol: "BTCUSDT", timestamp: 0 }];
		await persist({ tradeBars: bars });
		await persist({ tradeBars: [] });

		expect(insertTradeBars).toHaveBeenCalledTimes(1);
		expect(insertTradeBars).toHaveBeenCalledWith(bars);
	});

	it("should propagate a failed candle insert and not count its candles", async () => {
		insertCandles.mockRejectedValueOnce(new Error("MySQL down"));

		await expect(persist(FULL)).rejects.toMatchObject({
			message: expect.stringMatching(/Market data persist failed.*MySQL down/),
			cause: [expect.objectContaining({ message: "MySQL down" })],
		});

		expect((await CANDLES_PERSISTED_TOTAL.get()).values).toEqual([]);
	});
});
