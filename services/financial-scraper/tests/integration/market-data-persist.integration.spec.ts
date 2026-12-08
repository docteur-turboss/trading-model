import { describe, expect, it, jest } from "@jest/globals";
import { CandleInterval } from "@trading-model/contracts/market-data.types";
import type { Mock } from "jest-mock";

jest.mock(
	"../../src/adapters/outbound/persistence/schema/candles.schema",
	() => ({ insertCandles: jest.fn<(...args: any[]) => any>() })
);
jest.mock(
	"../../src/adapters/outbound/persistence/schema/order-book.schema",
	() => ({ insertOrderBook: jest.fn<(...args: any[]) => any>() })
);
jest.mock(
	"../../src/adapters/outbound/persistence/schema/ticker24h.schema",
	() => ({ insertTicker: jest.fn<(...args: any[]) => any>() })
);

import { insertCandles } from "../../src/adapters/outbound/persistence/schema/candles.schema";
import { insertOrderBook } from "../../src/adapters/outbound/persistence/schema/order-book.schema";
import { insertTicker } from "../../src/adapters/outbound/persistence/schema/ticker24h.schema";
import { MarketDataPersister } from "../../src/config/container";

describe("MarketDataPersister — persist integration", () => {
	const mockCandles = [{ symbol: "BTCUSDT", interval: CandleInterval.Min1 }];
	const mockOrderBook = { symbol: "BTCUSDT" };
	const mockTicker24h = [{ symbol: "BTCUSDT" }];

	it("should persist candles, orderBook and ticker when all present", async () => {
		await MarketDataPersister.persist({
			candles: mockCandles as never,
			orderBook: mockOrderBook as never,
			ticker24h: mockTicker24h as never,
			fetchedAt: Date.now(),
		});

		expect((insertCandles as Mock).mock.calls[0][1]).toBe(mockCandles);
		expect((insertOrderBook as Mock).mock.calls[0][1]).toEqual([mockOrderBook]);
		expect((insertTicker as Mock).mock.calls[0][1]).toBe(mockTicker24h);
	});
});
