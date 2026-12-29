import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import {
	candleSteps,
	savedCandleNorms,
} from "@trading-model/model-runtime/features/feature-builder";
import { makePRNG } from "@trading-model/model-runtime/prng";
import {
	Price,
	TradingSymbol,
	UnixTimestamp,
	Volume,
} from "@trading-model/primitives/primitives";
import { MarketDataBuffer } from "../../../src/domain/market-data-buffer";
import {
	feedCandles,
	makeCandle,
	resetFixtureSeq,
} from "../../fixtures/market-data.fixture";

const BTC = TradingSymbol.of("BTCUSDT");
const ETH = TradingSymbol.of("ETHUSDT");
const UNKNOWN = TradingSymbol.of("UNKNOWN");

type CandleOverrides = Omit<Parameters<typeof makeCandle>[0], "symbol">;
const add = (
	buffer: MarketDataBuffer,
	overrides: CandleOverrides,
	symbol = BTC
) => buffer.addCandle(symbol, makeCandle({ symbol, ...overrides }));
const at = (timestamp: number, close: number): CandleOverrides => ({
	timestamp: UnixTimestamp.of(timestamp),
	close: Price.of(close),
});
/** Candle number `idx` of a series with `barMs` bars. */
const bar = (idx: number, barMs = 60_000): CandleOverrides => ({
	timestamp: UnixTimestamp.of(idx * barMs),
	closeTimestamp: UnixTimestamp.of((idx + 1) * barMs - 1),
});
const closes = (count: number) =>
	Array.from({ length: count }, (_, i) =>
		makeCandle({ symbol: BTC, close: Price.of(100 + i) })
	);

describe("MarketDataBuffer", () => {
	let buffer: MarketDataBuffer;

	beforeEach(() => {
		resetFixtureSeq();
		buffer = new MarketDataBuffer({ maxSize: 100 });
	});

	describe("addCandles", () => {
		it.each([
			[undefined, 10000, 10001],
			[5, 5, 10],
		])("should bound a series (maxSize %s)", (maxSize, bound, fed) => {
			const bounded = new MarketDataBuffer({ maxSize });
			feedCandles(bounded, "BTCUSDT", fed);

			expect(bounded.getMaxSize()).toBe(bound);
			expect(bounded.getCandleCount(BTC)).toBe(bound);
		});

		it("should expose the close time of the newest candle", () => {
			expect(buffer.getLastCandleCloseTime(BTC)).toBeUndefined();

			add(buffer, bar(0));
			add(buffer, bar(1));

			expect(buffer.getLastCandleCloseTime(BTC)).toBe(119_999);
		});

		describe("re-sent candles", () => {
			const addMinute = (minute: number, close = 100) =>
				add(buffer, { ...bar(minute), close: Price.of(close) });
			const closeCount = () =>
				buffer.getSymbolState(BTC)?.norm.candle.close.toJSON().count;

			it("should keep one candle per timestamp across overlapping batches", () => {
				for (const minute of [1, 2, 3, 2, 3, 4]) {
					addMinute(minute);
				}

				const timestamps = buffer
					.getSymbolState(BTC)
					?.candles.map((candle) => candle.timestamp);
				expect(timestamps).toEqual([60000, 120000, 180000, 240000]);
				expect(closeCount()).toBe(4);
			});

			it("should replace the last candle with a later version of it", () => {
				addMinute(1);
				addMinute(2);
				addMinute(2, 110);

				const candles = buffer.getSymbolState(BTC)?.candles ?? [];
				expect(candles).toHaveLength(2);
				expect(candles[1].close).toBe(110);
				expect(closeCount()).toBe(2);
			});

			it("should drop a candle older than the last one", () => {
				addMinute(5);
				addMinute(3);

				expect(buffer.getCandleCount(BTC)).toBe(1);
				expect(closeCount()).toBe(1);
			});
		});

		it("should not evict a symbol within the LRU memory budget", () => {
			const lru = new MarketDataBuffer({
				maxMemoryBytes: 1049,
			});
			add(lru, at(1, 50000));
			add(lru, at(1, 3000), ETH);

			expect(lru.getCandleCount(BTC)).toBe(1);
		});

		it("should evict symbols under memory pressure until at least one remains", () => {
			const lru = new MarketDataBuffer({
				maxMemoryBytes: 10,
			});
			feedCandles(lru, "BTCUSDT", 3);
			feedCandles(lru, "ETHUSDT", 3);
			add(lru, at(1, 100), TradingSymbol.of("SOLUSDT"));

			expect(lru.getSymbols().length).toBeGreaterThan(0);
			expect(lru.getSymbols().length).toBeLessThanOrEqual(3);
		});
	});

	describe("buildMarketSteps", () => {
		describe("gaps and inconsistent candles", () => {
			const feed = (barMs: number, positions: number[]) => {
				for (const idx of positions) {
					add(buffer, bar(idx, barMs));
				}
				return buffer.buildMarketSteps(BTC).map((step) => step.timestamp);
			};
			const range = (from: number, to: number) =>
				Array.from({ length: to - from }, (_, i) => from + i);

			it("should not link the two sides of a 1-minute gap", () => {
				const timestamps = feed(60_000, [...range(0, 20), ...range(120, 140)]);

				expect(timestamps).toEqual(range(121, 140).map((m) => m * 60_000));
			});

			it("should keep a 1-minute series across one missing bar (#4509)", () => {
				const timestamps = feed(60_000, [...range(0, 20), ...range(21, 40)]);

				expect(timestamps).toEqual(
					[...range(1, 20), ...range(21, 40)].map((m) => m * 60_000)
				);
			});

			it.each([
				["keep a weekend inside", [0, 1, 2, 5, 6], [1, 2, 5, 6]],
				[
					"keep one missing day next to a weekend",
					[0, 1, 2, 7, 8],
					[1, 2, 7, 8],
				],
				["cut after a 6-day gap", [0, 1, 2, 8, 9], [9]],
			])("should %s a daily series", (_label, days, kept) => {
				const day = 86_400_000;
				expect(feed(day, days)).toEqual(kept.map((d) => d * day));
			});
		});

		it("should build one step per candle after the first", () => {
			feedCandles(buffer, "BTCUSDT", 50);

			expect(buffer.buildMarketSteps(BTC)).toHaveLength(49);
		});

		it("should return empty array with fewer than 2 candles", () => {
			feedCandles(buffer, "BTCUSDT", 1);

			expect(buffer.buildMarketSteps(BTC)).toEqual([]);
			expect(buffer.buildMarketSteps(UNKNOWN)).toEqual([]);
			expect(buffer.getCandleCount(UNKNOWN)).toBe(0);
		});

		it("fills each step at the next candle's open, the last at its close", () => {
			[
				{ open: 90, close: 100 },
				{ open: 101, close: 150 },
				{ open: 152, close: 160 },
			].forEach(({ open, close }, idx) => {
				add(buffer, { ...at(idx + 1, close), open: Price.of(open) });
			});

			const steps = buffer.buildMarketSteps(BTC);

			expect(steps.map((step) => [step.price, step.fillPrice])).toEqual([
				[150, 152],
				[160, undefined],
			]);
		});
	});

	describe("getAllWindows", () => {
		it("should return null with fewer than 10 steps or an unknown symbol", () => {
			feedCandles(buffer, "BTCUSDT", 10);

			expect(buffer.getAllWindows(BTC)).toBeNull();
			expect(buffer.getAllWindows(UNKNOWN)).toBeNull();
		});
	});

	it("should report the candle count and symbol count after each insertion", () => {
		const onDataAdded = jest.fn<(...args: any[]) => any>();
		const observed = new MarketDataBuffer({ maxSize: 50, onDataAdded });

		feedCandles(observed, "BTCUSDT", 3);
		feedCandles(observed, "ETHUSDT", 1);

		expect(onDataAdded).toHaveBeenCalledTimes(4);
		expect(onDataAdded).toHaveBeenNthCalledWith(3, "BTCUSDT", 3, 1);
		expect(onDataAdded).toHaveBeenLastCalledWith("ETHUSDT", 1, 2);
	});

	it("reports and drops a candle whose low and high do not bound open and close", () => {
		const onInconsistentCandle = jest.fn<(...args: any[]) => any>();
		const observed = new MarketDataBuffer({ onInconsistentCandle });

		add(observed, bar(0));
		add(observed, { ...bar(1), low: Price.of(101) });
		add(observed, { ...bar(2), high: Price.of(101) });

		expect(onInconsistentCandle).toHaveBeenNthCalledWith(2, BTC);
		expect(observed.getCandleCount(BTC)).toBe(1);
	});

	describe("replaceCandles", () => {
		it("gives a buffer with a longer history the same window as a new one", () => {
			const window = closes(5);
			const fresh = new MarketDataBuffer();
			const old = new MarketDataBuffer();
			feedCandles(old, "BTCUSDT", 20, (i) => i * 7);

			fresh.replaceCandles(BTC, window);
			old.replaceCandles(BTC, window);

			expect(old.getSymbolState(BTC)).toEqual(fresh.getSymbolState(BTC));
			expect(old.getCandleCount(BTC)).toBe(5);
		});

		it("evicts once per replaced series", () => {
			const evict = jest.spyOn((buffer as any)._stateManager, "_evictIfNeeded");

			feedCandles(buffer, "BTCUSDT", 1, (i) => i);
			evict.mockClear();
			buffer.replaceCandles(BTC, closes(50));

			expect(evict).toHaveBeenCalledTimes(1);
		});

		it("publishes the statistics training used, so a decision continuing them gets the training features (issue #5097)", () => {
			const random = makePRNG(7);
			let close = 100;
			// A 10-minute gap at bar 15 000: training normalises from there on.
			const series = Array.from({ length: 20_000 }, (_, i) => {
				const open = close;
				close = open * (1 + (random() - 0.5) * 0.01);
				return makeCandle({
					symbol: BTC,
					...bar(i < 15_000 ? i : i + 10),
					open: Price.of(open),
					close: Price.of(close),
					high: Price.of(Math.max(open, close) * 1.001),
					low: Price.of(Math.min(open, close) * 0.999),
					volume: Volume.of(1000 + random() * 500),
				});
			});
			const published = new MarketDataBuffer({ maxSize: 30_000 });
			published.replaceCandles(BTC, series.slice(0, -500));
			const manifest = JSON.parse(
				JSON.stringify(published.snapshotNormalization(BTC))
			);
			const trained = new MarketDataBuffer({ maxSize: 30_000 });
			trained.replaceCandles(BTC, series);
			const last = (
				steps: { features: { toFloat32Array(): Float32Array } }[]
			) => steps[steps.length - 1].features.toFloat32Array();

			const served = last(
				candleSteps(series.slice(-500), undefined, savedCandleNorms(manifest))
			);

			const expected = last(trained.buildMarketSteps(BTC));
			expect(
				Math.max(...served.map((value, i) => Math.abs(value - expected[i])))
			).toBeLessThan(1e-4);
		});
	});
});
