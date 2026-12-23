import { describe, expect, it, jest } from "@jest/globals";
import { TradingSymbol } from "@trading-model/primitives/primitives";
import type { BinanceAggTrade } from "../../../../../src/adapters/outbound/binance/binance.api";
import type { BinanceClient } from "../../../../../src/adapters/outbound/binance/binance.client";
import {
	fetchTradeWindow,
	MAX_AGG_TRADE_PAGES,
	TRADE_WINDOW_MINUTES,
} from "../../../../../src/adapters/outbound/binance/binance-data-fetcher";
import { normalizeTradeBars } from "../../../../../src/adapters/outbound/binance/normalizers/trades";

const BTC = TradingSymbol.of("BTCUSDT");
const MIN = 60_000;
const trade = (a: number, T: number, q = "1", m = false): BinanceAggTrade => ({
	a,
	p: "100",
	q,
	T,
	m,
});

describe("normalizeTradeBars", () => {
	it("aggregates per minute: count, volume, taker buys, largest trade; skips trades outside the window", () => {
		const bars = normalizeTradeBars(BTC, {
			trades: [
				trade(1, MIN - 1), // before the window
				trade(2, MIN, "2", false),
				trade(3, MIN + 5, "0.5", true),
				trade(4, 3 * MIN + 1, "4"),
				trade(5, 4 * MIN), // `to` is exclusive
			],
			from: MIN,
			to: 4 * MIN,
		});

		expect(bars).toEqual([
			expect.objectContaining({
				timestamp: MIN,
				tradeCount: 2,
				volume: 2.5,
				buyVolume: 2,
				maxTradeQuantity: 2,
			}),
			expect.objectContaining({ timestamp: 3 * MIN, tradeCount: 1, volume: 4 }),
		]);
	});

	it("throws on an unreadable quantity, so the whole part is left out", () => {
		expect(() =>
			normalizeTradeBars(BTC, {
				trades: [trade(1, MIN, "x")],
				from: 0,
				to: 2 * MIN,
			})
		).toThrow("Unreadable aggregate trade 1");
	});
});

describe("fetchTradeWindow", () => {
	const now = 10 * MIN + 30_000;
	const to = 10 * MIN;
	const client = (pages: BinanceAggTrade[][]) => {
		const getAggTrades = jest.fn<BinanceClient["getAggTrades"]>();
		for (const page of pages) {
			getAggTrades.mockResolvedValueOnce(page);
		}
		return { getAggTrades } as unknown as jest.Mocked<BinanceClient>;
	};
	const full = (firstId: number, T: number) =>
		Array.from({ length: 1000 }, (_, i) => trade(firstId + i, T));

	it("asks the last closed minutes, then pages by id until a short page", async () => {
		const c = client([full(1, to - 2 * MIN), [trade(1001, to - 1000)]]);

		const window = await fetchTradeWindow(c, BTC, now);

		expect(window).toMatchObject({ from: to - TRADE_WINDOW_MINUTES * MIN, to });
		expect(window.trades).toHaveLength(1001);
		expect(c.getAggTrades.mock.calls.map(([query]) => query)).toEqual([
			{
				symbol: BTC,
				startTime: to - TRADE_WINDOW_MINUTES * MIN,
				endTime: to - 1,
				limit: 1000,
			},
			{ symbol: BTC, fromId: 1001, limit: 1000 },
		]);
	});

	it("leaves a minute still open on a pod clock 2 s ahead out of the window", async () => {
		const window = await fetchTradeWindow(client([[]]), BTC, to + 1000);
		expect(window.to).toBe(to - MIN);
	});

	it("past the page cap, ends the window at the minute of the last trade read", async () => {
		const pages = Array.from({ length: MAX_AGG_TRADE_PAGES }, (_, i) =>
			full(1 + i * 1000, to - 2 * MIN + 1)
		);
		pages[pages.length - 1] = full(1 + (pages.length - 1) * 1000, to - MIN + 5);
		const c = client(pages);

		const window = await fetchTradeWindow(c, BTC, now);

		expect(c.getAggTrades).toHaveBeenCalledTimes(MAX_AGG_TRADE_PAGES);
		expect(window.to).toBe(to - MIN);
	});

	it("resumes at the end of a cut window instead of the fixed span, so the next cycle reaches the later minutes", async () => {
		const c = client([[]]);

		const window = await fetchTradeWindow(c, BTC, now, undefined, to - 6 * MIN);

		expect(window.from).toBe(to - 6 * MIN);
		expect(c.getAggTrades.mock.calls[0]?.[0]).toMatchObject({
			startTime: to - 6 * MIN,
		});
	});
});
