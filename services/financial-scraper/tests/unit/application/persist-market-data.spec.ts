import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { CandleInterval } from "@trading-model/contracts/market-data.types";

jest.mock(
	"../../../src/adapters/outbound/persistence/schema/candles.schema",
	() => ({
		insertCandles: jest.fn<(...args: any[]) => any>(),
	})
);
jest.mock(
	"../../../src/adapters/outbound/persistence/schema/order-book.schema",
	() => ({
		insertOrderBook: jest.fn<(...args: any[]) => any>(),
	})
);
jest.mock(
	"../../../src/adapters/outbound/persistence/schema/ticker24h.schema",
	() => ({
		insertTicker: jest.fn<(...args: any[]) => any>(),
	})
);

import { insertCandles } from "../../../src/adapters/outbound/persistence/schema/candles.schema";
import { insertOrderBook } from "../../../src/adapters/outbound/persistence/schema/order-book.schema";
import { insertTicker } from "../../../src/adapters/outbound/persistence/schema/ticker24h.schema";
import { MarketDataPersister } from "../../../src/config/container";
import { CANDLES_PERSISTED_TOTAL } from "../../../src/config/metrics";

const MOCK_MODEL = {
	insertCandles: jest.mocked(insertCandles),
	insertOrderBook: jest.mocked(insertOrderBook),
	insertTicker: jest.mocked(insertTicker),
};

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
	MarketDataPersister.persist({ fetchedAt: Date.now(), ...payload } as any);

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

	it("should not count candles whose insert failed", async () => {
		MOCK_MODEL.insertCandles.mockRejectedValueOnce(new Error("MySQL down"));

		await expect(persist({ candles: [candle()] })).rejects.toMatchObject({
			cause: [expect.objectContaining({ message: "MySQL down" })],
		});

		expect((await CANDLES_PERSISTED_TOTAL.get()).values).toEqual([]);
	});

	it.each([
		["candles", { candles: FULL.candles, ticker24h: [] }, [1, 0, 0]],
		["an order book", { candles: [], orderBook: FULL.orderBook }, [0, 1, 0]],
		["tickers", { candles: [], ticker24h: FULL.ticker24h }, [0, 0, 1]],
		["everything", FULL, [1, 1, 1]],
		["no data", { candles: [] }, [0, 0, 0]],
	])("should persist a payload with %s", async (_label, payload, calls) => {
		await persist(payload);

		expect(
			Object.values(MOCK_MODEL).map((insert) => insert.mock.calls.length)
		).toEqual(calls);
	});

	it("should propagate error when candle insertion throws", async () => {
		MOCK_MODEL.insertCandles.mockRejectedValueOnce(new Error("DB error"));

		await expect(persist(FULL)).rejects.toThrow(
			/Market data persist failed.*DB error/
		);
	});
});
