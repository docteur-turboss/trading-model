import { describe, expect, it, jest } from "@jest/globals";
import { TradingSymbol } from "@trading-model/primitives/primitives";
import type { BinanceAggTrade } from "../../../../../src/adapters/outbound/binance/binance.api";
import type { BinanceClient } from "../../../../../src/adapters/outbound/binance/binance.client";
import {
	fetchTradeWindow,
	MAX_AGG_TRADE_PAGES,
	TRADE_WINDOW_MINUTES,
} from "../../../../../src/adapters/outbound/binance/binance-data-fetcher";
import {
	BAN_BACKOFF_BASE_MS,
	BinanceMarketDataSource,
} from "../../../../../src/adapters/outbound/binance/binance-market-data-source";
import { normalizeTradeBars } from "../../../../../src/adapters/outbound/binance/normalizers/trades";
import { SourceQuarantine } from "../../../../../src/application/source-quarantine";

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

	it("caps the window at 1 h when the resume point is older, so Binance accepts the request", async () => {
		const c = client([[]]);

		const window = await fetchTradeWindow(
			c,
			BTC,
			now + 3 * 60 * MIN,
			undefined,
			to - 2 * 60 * MIN
		);

		expect(window.to - window.from).toBe(60 * MIN);
		expect(c.getAggTrades.mock.calls[0]?.[0]).toMatchObject({
			startTime: window.from,
			endTime: window.to - 1,
		});
	});

	it("through the source: busy minutes are read by later cycles, within the page cap, and a failed persist does not advance", async () => {
		const all = Array.from({ length: 12_000 }, (_, i) =>
			trade(i + 1, to - 3 * MIN + Math.floor((i / 12_000) * 3 * MIN))
		);
		const getAggTrades = jest.fn<BinanceClient["getAggTrades"]>(
			async (query) => {
				const start =
					query.fromId === undefined
						? all.findIndex((t) => t.T >= (query.startTime ?? 0))
						: query.fromId - 1;
				return start < 0 ? [] : all.slice(start, start + 1000);
			}
		);
		const source = new BinanceMarketDataSource(
			{
				getAggTrades,
				getOrderBook: jest.fn(async () => {
					throw new Error("skip");
				}),
				getCandlestickData: jest.fn(async () => {
					throw new Error("skip");
				}),
				get24hrTickerStats: jest.fn(async () => {
					throw new Error("skip");
				}),
			} as unknown as BinanceClient,
			new SourceQuarantine(BAN_BACKOFF_BASE_MS, 1)
		);
		jest.useFakeTimers({ now });
		try {
			const cycle = async () => {
				getAggTrades.mockClear();
				const snap = await source.fetchSnapshot({ symbol: BTC });
				return {
					pages: getAggTrades.mock.calls.length,
					first: getAggTrades.mock.calls[0]?.[0].startTime,
					bars: snap.tradeBars?.length ?? 0,
				};
			};
			const one = await cycle();
			expect(one.pages).toBeLessThanOrEqual(MAX_AGG_TRADE_PAGES);
			const retry = await cycle(); // persist failed: no confirm
			expect(retry.first).toBe(one.first);
			source.confirm(BTC);
			jest.setSystemTime(now + TRADE_WINDOW_MINUTES * MIN);
			const next = await cycle();
			// The fixed span would start at to - 3 min = 10 min and drop minute 9.
			expect(next.first).toBe(to - MIN);
			expect(next.pages).toBeLessThanOrEqual(MAX_AGG_TRADE_PAGES);
		} finally {
			jest.useRealTimers();
		}
	});
});
