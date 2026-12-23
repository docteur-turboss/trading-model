import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import { CandleInterval } from "@trading-model/contracts/market-data.types";
import { Limit, TradingSymbol } from "@trading-model/primitives/primitives";

jest.mock(
	"../../../../../src/adapters/outbound/binance/normalizers/order-book"
);
jest.mock("../../../../../src/adapters/outbound/binance/normalizers/candles");
jest.mock("../../../../../src/adapters/outbound/binance/normalizers/ticker");

import type { BinanceClient } from "../../../../../src/adapters/outbound/binance/binance.client";
import {
	BAN_BACKOFF_BASE_MS,
	BinanceMarketDataSource,
} from "../../../../../src/adapters/outbound/binance/binance-market-data-source";
import { normalizeCandles } from "../../../../../src/adapters/outbound/binance/normalizers/candles";
import { normalizeOrderBook } from "../../../../../src/adapters/outbound/binance/normalizers/order-book";
import { normalizeTicker24h } from "../../../../../src/adapters/outbound/binance/normalizers/ticker";
import { SourceQuarantine } from "../../../../../src/application/source-quarantine";
import {
	CANDLES_REJECTED_TOTAL,
	SNAPSHOT_PARTS_FAILED_TOTAL,
} from "../../../../../src/config/metrics";

const binanceClient: jest.Mocked<BinanceClient> = {
	getOrderBook: jest.fn(),
	getCandlestickData: jest.fn(),
	getAggTrades: jest.fn(),
	get24hrTickerStats: jest.fn(),
};

const BTC = TradingSymbol.of("BTCUSDT");
const ETH = TradingSymbol.of("ETHUSDT");

const MOCK_NORMALIZER_ORDER_BOOK = jest.mocked(normalizeOrderBook);
const MOCK_NORMALIZER_CANDLES = jest.mocked(normalizeCandles);
const MOCK_NORMALIZER_TICKER24H = jest.mocked(normalizeTicker24h);

const failAll = (error: Error) => {
	for (const mock of [
		binanceClient.getOrderBook,
		binanceClient.getCandlestickData,
		binanceClient.getAggTrades,
		binanceClient.get24hrTickerStats,
	]) {
		mock.mockRejectedValueOnce(error);
	}
};

const expectCounted = async (
	counter: typeof CANDLES_REJECTED_TOTAL | typeof SNAPSHOT_PARTS_FAILED_TOTAL,
	labels: Record<string, string>
) =>
	expect((await counter.get()).values).toEqual([
		expect.objectContaining({ labels, value: 1 }),
	]);

const newBan = () => new SourceQuarantine(BAN_BACKOFF_BASE_MS, 1);

describe("BinanceMarketDataSource", () => {
	const source = new BinanceMarketDataSource(binanceClient, newBan());
	const request = {
		symbol: BTC,
		interval: CandleInterval.Min1,
		candleLimit: Limit.of(50, 5000),
		orderBookLimit: Limit.of(10, 5000),
	};

	const mockNormalized = {
		orderBook: { symbol: BTC },
		candles: [
			{ symbol: BTC, interval: CandleInterval.Min1, closeTimestamp: 1 },
		],
		ticker24h: [{ symbol: BTC }],
	};

	beforeEach(() => {
		jest.clearAllMocks();

		binanceClient.getOrderBook.mockResolvedValue({ bids: [], asks: [] });
		binanceClient.getCandlestickData.mockResolvedValue([]);
		binanceClient.get24hrTickerStats.mockResolvedValue([]);
		binanceClient.getAggTrades.mockResolvedValue([]);

		MOCK_NORMALIZER_ORDER_BOOK.mockReturnValue(
			mockNormalized.orderBook as never
		);
		MOCK_NORMALIZER_CANDLES.mockReturnValue(mockNormalized.candles as never);
		MOCK_NORMALIZER_TICKER24H.mockReturnValue(
			mockNormalized.ticker24h as never
		);
	});

	it("beginCycle fetches the ticker once for all symbols and isolates a missing one", async () => {
		binanceClient.get24hrTickerStats.mockResolvedValueOnce([
			{ symbol: BTC },
		] as any);
		const cycle = new BinanceMarketDataSource(binanceClient, newBan());
		cycle.beginCycle([BTC, ETH]);
		await cycle.fetchSnapshot({ symbol: BTC });
		const eth = await cycle.fetchSnapshot({ symbol: ETH });

		expect(binanceClient.get24hrTickerStats).toHaveBeenCalledTimes(1);
		expect(binanceClient.get24hrTickerStats).toHaveBeenCalledWith(
			[BTC, ETH],
			undefined
		);
		expect(eth.ticker24h).toBeUndefined();
		expect(binanceClient.getCandlestickData).toHaveBeenCalledWith(
			expect.objectContaining({ limit: 1000 }),
			undefined
		);
	});

	describe("fetchSnapshot", () => {
		it("should call all 4 Binance client functions in parallel", async () => {
			binanceClient.getAggTrades.mockResolvedValueOnce([
				{ a: 1, p: "1", q: "2", T: Date.now() - 90_000, m: false },
			]);
			const result = await source.fetchSnapshot(request);

			expect(result.tradeBars).toEqual([
				expect.objectContaining({ tradeCount: 1, buyVolume: 2 }),
			]);
			expect(binanceClient.getAggTrades).toHaveBeenCalledWith(
				expect.objectContaining({ symbol: BTC, limit: 1000 }),
				undefined
			);

			expect(binanceClient.getOrderBook).toHaveBeenCalledWith(
				{
					symbol: BTC,
					limit: request.orderBookLimit,
				},
				undefined
			);
			expect(binanceClient.getCandlestickData).toHaveBeenCalledWith(
				{
					symbol: BTC,
					limit: request.candleLimit,
					interval: CandleInterval.Min1,
				},
				undefined
			);
			expect(binanceClient.get24hrTickerStats).toHaveBeenCalledWith(
				[BTC],
				undefined
			);
		});

		it("should leave out the candle that is still open", async () => {
			const now = Date.now();
			const closed = { symbol: BTC, closeTimestamp: now - 5_000 };
			const open = { symbol: BTC, closeTimestamp: now + 60_000 };
			MOCK_NORMALIZER_CANDLES.mockReturnValue([closed, open] as never);

			const result = await source.fetchSnapshot(request);

			expect(result.candles).toEqual([closed]);
		});

		it("drops and counts a lone candle jumping from the reference close", async () => {
			CANDLES_REJECTED_TOTAL.reset();
			MOCK_NORMALIZER_CANDLES.mockReturnValue([
				{ symbol: BTC, close: 1000, timestamp: 1, closeTimestamp: 1 },
			] as never);

			const result = await source.fetchSnapshot({
				...request,
				referenceClose: 100,
			});

			expect(result.candles).toEqual([]);
			await expectCounted(CANDLES_REJECTED_TOTAL, { reason: "price_jump" });
		});

		it("counts a dropped candle once when the cursor reads it again", async () => {
			CANDLES_REJECTED_TOTAL.reset();
			MOCK_NORMALIZER_CANDLES.mockReturnValue([
				{ symbol: BTC, close: 1000, timestamp: 5, closeTimestamp: 5 },
			] as never);
			const jumping = { ...request, referenceClose: 100 };

			const first = await source.fetchSnapshot(jumping);
			await source.fetchSnapshot(jumping);

			expect(first.heldFrom).toBe(5);
			const [series] = (await CANDLES_REJECTED_TOTAL.get()).values;
			expect(series.value).toBe(1);
		});

		it("should keep the other parts when one endpoint fails", async () => {
			SNAPSHOT_PARTS_FAILED_TOTAL.reset();
			binanceClient.getOrderBook.mockRejectedValueOnce(new Error("depth 500"));

			const result = await source.fetchSnapshot(request);

			expect(result.orderBook).toBeUndefined();
			expect(MOCK_NORMALIZER_ORDER_BOOK).not.toHaveBeenCalled();
			expect(result.candles).toEqual(mockNormalized.candles);
			await expectCounted(SNAPSHOT_PARTS_FAILED_TOTAL, { part: "orderBook" });
		});

		describe("429/418/403/451 quarantine", () => {
			const ban = (status: number, retryAfter?: string) =>
				Object.assign(new Error(String(status)), {
					response: { status, headers: { "retry-after": retryAfter } },
				});
			beforeEach(() => {
				jest.useFakeTimers({ now: 1_000_000 });
			});
			afterEach(() => {
				jest.useRealTimers();
			});

			it.each([429, 418, 451, 403])(
				"makes no call after a %i until the backoff ends, then probes",
				async (status) => {
					const banned = new BinanceMarketDataSource(binanceClient, newBan());
					failAll(ban(status));
					await expect(banned.fetchSnapshot(request)).rejects.toThrow();
					binanceClient.getOrderBook.mockClear();
					binanceClient.get24hrTickerStats.mockClear();

					jest.advanceTimersByTime(60_000);
					banned.beginCycle([BTC]);
					await expect(banned.fetchSnapshot(request)).rejects.toThrow(
						"quarantined"
					);
					expect(binanceClient.getOrderBook).not.toHaveBeenCalled();
					expect(binanceClient.get24hrTickerStats).not.toHaveBeenCalled();

					jest.advanceTimersByTime(5 * 60_000);
					await banned.fetchSnapshot(request);
					expect(binanceClient.getOrderBook).toHaveBeenCalledTimes(1);
				}
			);

			it("quarantines on a 418 of one endpoint while the others answer", async () => {
				const banned = new BinanceMarketDataSource(binanceClient, newBan());
				binanceClient.getOrderBook.mockRejectedValueOnce(ban(418));
				await banned.fetchSnapshot(request);
				binanceClient.getOrderBook.mockClear();

				banned.beginCycle([BTC]);
				await expect(banned.fetchSnapshot(request)).rejects.toThrow(
					"quarantined"
				);
				expect(binanceClient.getOrderBook).not.toHaveBeenCalled();
			});

			it("sends no more request of a symbol in flight once another one is banned", async () => {
				const eth = new BinanceMarketDataSource(binanceClient, newBan());
				const firstPage = Array.from({ length: 1000 }, (_, a) => ({
					a,
					p: "1",
					q: "1",
					T: 1,
					m: false,
				}));
				let release: (page: typeof firstPage) => void = () => undefined;
				binanceClient.getAggTrades.mockReturnValueOnce(
					new Promise((resolve) => {
						release = resolve as typeof release;
					})
				);
				binanceClient.getOrderBook.mockRejectedValueOnce(ban(429));
				const inFlight = eth.fetchSnapshot({ ...request, symbol: ETH });
				await eth.fetchSnapshot(request).catch(() => undefined);
				release(firstPage);
				await inFlight.catch(() => undefined);

				expect(
					binanceClient.getAggTrades.mock.calls.filter(
						([query]) => query.symbol === ETH
					)
				).toHaveLength(1);
			});
		});
	});
});
