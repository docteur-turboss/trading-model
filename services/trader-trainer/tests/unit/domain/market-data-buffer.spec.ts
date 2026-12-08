import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import {
	Price,
	TradingSymbol,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";
import { EvictionPolicy } from "../../../src/domain/eviction-policy";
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

		it("should start with no symbols and zero candle count", () => {
			expect(buffer.getSymbols()).toEqual([]);
			expect(buffer.getCandleCount(UNKNOWN)).toBe(0);
		});

		it("should track multiple symbols independently", () => {
			feedCandles(buffer, "BTCUSDT", 3);
			feedCandles(buffer, "ETHUSDT", 4);

			expect(buffer.getCandleCount(BTC)).toBe(3);
			expect(buffer.getCandleCount(ETH)).toBe(4);
			expect(buffer.getSymbols()).toContain("BTCUSDT");
			expect(buffer.getSymbols()).toContain("ETHUSDT");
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
				evictionPolicy: EvictionPolicy.Lru,
			});
			add(lru, at(1, 50000));
			add(lru, at(1, 3000), ETH);

			expect(lru.getCandleCount(BTC)).toBe(1);
		});

		it("should evict symbols under memory pressure until at least one remains", () => {
			const lru = new MarketDataBuffer({
				maxMemoryBytes: 10,
				evictionPolicy: EvictionPolicy.Lru,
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

			it("should keep a weekend inside a daily series", () => {
				expect(feed(86_400_000, [0, 1, 2, 5, 6])).toHaveLength(4);
			});

			it("should cut a daily series after a 5-day gap", () => {
				expect(feed(86_400_000, [0, 1, 2, 7, 8])).toEqual([8 * 86_400_000]);
			});

			it("should refuse a candle whose low and high do not bound open and close", () => {
				add(buffer, bar(0));
				add(buffer, { ...bar(1), low: Price.of(101) });
				add(buffer, { ...bar(2), high: Price.of(101) });

				expect(buffer.getCandleCount(BTC)).toBe(1);
			});
		});

		it("should return empty array with fewer than 2 candles", () => {
			feedCandles(buffer, "BTCUSDT", 1);

			expect(buffer.buildMarketSteps(BTC)).toEqual([]);
			expect(buffer.buildMarketSteps(UNKNOWN)).toEqual([]);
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

	describe("features", () => {
		it("should build N-1 steps of 18 finite features with the bias at 17", () => {
			feedCandles(buffer, "BTCUSDT", 50);

			const steps = buffer.buildMarketSteps(BTC);

			expect(steps).toHaveLength(49);
			const first = steps[0].features.toFloat32Array();
			expect(first).toHaveLength(18);
			expect(first.every(Number.isFinite)).toBe(true);
			for (const step of steps) {
				expect(step.features.toFloat32Array()[17]).toBe(1.0);
			}
		});

		it("should compute price change correctly", () => {
			add(buffer, at(1, 100));
			add(buffer, at(2, 110));

			const [step] = buffer.buildMarketSteps(BTC);

			expect(step.features.toFloat32Array()[2]).toBeCloseTo(0.1, 5);
		});

		it("should handle edge case feature values gracefully", () => {
			const flat = Price.of(60);
			add(buffer, { ...at(1, 0), closeTimestamp: UnixTimestamp.of(20_000) });
			add(buffer, {
				...at(2, 60),
				open: flat,
				high: flat,
				low: flat,
				closeTimestamp: UnixTimestamp.of(30_000),
			});

			const steps = buffer.buildMarketSteps(BTC);

			expect(steps).toHaveLength(1);
			const values = steps[0].features.toFloat32Array();
			expect(Array.from(values.slice(2, 5))).toEqual([0, 0, 0]);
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

	it("reports a candle whose high is below its close and does not store it", () => {
		const onInconsistentCandle = jest.fn<(...args: any[]) => any>();
		const observed = new MarketDataBuffer({ onInconsistentCandle });

		add(observed, { high: Price.of(1), close: Price.of(100) });

		expect(onInconsistentCandle).toHaveBeenCalledWith(BTC);
		expect(observed.getCandleCount(BTC)).toBe(0);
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
	});
});
