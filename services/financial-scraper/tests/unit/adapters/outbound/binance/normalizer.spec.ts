import { describe, expect, it } from "@jest/globals";
import { CandleInterval } from "@trading-model/contracts/market-data.types";
import {
	TradingSymbol,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";
import { normalizeCandles } from "../../../../../src/adapters/outbound/binance/normalizers/candles";
import { normalizeOrderBook } from "../../../../../src/adapters/outbound/binance/normalizers/order-book";
import { normalizeTicker24h } from "../../../../../src/adapters/outbound/binance/normalizers/ticker";
import {
	mock24hrTickerResponse,
	mockCandlestickResponse,
	mockDepthResponse,
} from "../../../../fixtures/binance.fixture";

const SYMBOL = TradingSymbol.of("BTCUSDT");

const SYMBOL_QUERY = { symbol: SYMBOL };
const CANDLE_QUERY = { symbol: SYMBOL, interval: CandleInterval.Min1 };

describe("Binance normalizers", () => {
	describe("orderBook", () => {
		it("should normalize depth response to OrderBookData", () => {
			const result = normalizeOrderBook(SYMBOL_QUERY, mockDepthResponse);
			expect(result).toMatchObject({
				symbol: "BTCUSDT",
				source: "binance",
				market: "crypto",
				timestamp: expect.any(Number),
			});
			expect([...result.bids]).toEqual([
				{ price: 0.0024, quantity: 10 },
				{ price: 0.0023, quantity: 5 },
			]);
			expect(result.asks.size).toBe(2);
		});
	});

	describe("candles", () => {
		it("should normalize candlestick response to CandleData array", () => {
			const result = normalizeCandles(CANDLE_QUERY, mockCandlestickResponse);
			expect(result).toHaveLength(1);
			expect(result[0]).toMatchObject({
				symbol: "BTCUSDT",
				interval: CandleInterval.Min1,
				open: 0.0163479,
				high: 0.8,
				low: 0.015758,
				close: 0.015771,
				volume: 148976.11427815,
				closeTimestamp: 1499644799999,
				trades: 308,
				timestamp: 1499040000000,
			});
		});

		it("should drop candles with empty or invalid values, keep the others", () => {
			const good = mockCandlestickResponse[0];
			const result = normalizeCandles(CANDLE_QUERY, [
				good,
				{ ...good, high: "0.001" as any },
				{ ...good, open: "" as any },
				{ ...good, volume: "abc" as any },
				{ ...good, volume: "" as any },
				{ ...good, volume: "-1" as any },
				{ ...good, numberOfTrades: 1.5 },
				{ ...good, numberOfTrades: -1 },
				{ ...good, openTime: UnixTimestamp.of(1) },
			]);
			expect(result.map((c) => c.timestamp)).toEqual([good.openTime, 1]);
		});

		it("should keep a candle nobody traded in, with trades = 0", () => {
			const result = normalizeCandles(CANDLE_QUERY, [
				{ ...mockCandlestickResponse[0], numberOfTrades: 0 },
			]);
			expect(result).toHaveLength(1);
			expect(result[0].trades).toBe(0);
		});
	});

	describe("ticker24h", () => {
		it("should normalize 24hr ticker response to TickerData array", () => {
			const result = normalizeTicker24h(mock24hrTickerResponse);
			expect(result).toHaveLength(1);
			expect(result[0]).toMatchObject({
				symbol: "BTCUSDT",
				open: 99,
				high: 100,
				low: 0.1,
				last: 4.000002,
				volume: 8913.3,
			});
		});
	});
});
