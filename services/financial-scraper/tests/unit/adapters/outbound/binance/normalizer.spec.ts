import { describe, expect, it } from "@jest/globals";
import { CandleInterval } from "@trading-model/contracts/market-data.types";
import { TradingSymbol } from "@trading-model/primitives/primitives";
import { normalizeCandles } from "../../../../../src/adapters/outbound/binance/normalizers/candles";
import { normalizeOrderBook } from "../../../../../src/adapters/outbound/binance/normalizers/order-book";
import { normalizeTicker24h } from "../../../../../src/adapters/outbound/binance/normalizers/ticker";
import { CANDLES_REJECTED_TOTAL } from "../../../../../src/config/metrics";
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

		const rejected = async () =>
			(await CANDLES_REJECTED_TOTAL.get()).values.find(
				(v) => v.labels.reason === "invalid"
			)?.value ?? 0;

		it("should drop candles with empty or invalid values, keep the others and count them", async () => {
			const good = mockCandlestickResponse[0];
			const bad = (index: number, value: string | number) =>
				good.map((field, i) => (i === index ? value : field)) as typeof good;
			const before = await rejected();
			const result = normalizeCandles(CANDLE_QUERY, [
				good,
				bad(2, "0.001"),
				bad(1, ""),
				bad(5, "abc"),
				bad(5, ""),
				bad(5, "-1"),
				bad(8, 1.5),
				bad(8, -1),
				bad(0, 1),
			]);
			expect(result.map((c) => c.timestamp)).toEqual([good[0], 1]);
			expect((await rejected()) - before).toBe(7);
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
