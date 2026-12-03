import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import { TradingSymbol } from "@trading-model/primitives/primitives";

const MOCK_LOGGER = {
	info: jest.fn<(...args: any[]) => any>(),
	warn: jest.fn<(...args: any[]) => any>(),
	error: jest.fn<(...args: any[]) => any>(),
};
jest.mock("@trading-model/contracts/logger-registry", () => ({
	getLogger: () => MOCK_LOGGER,
}));

import { TrainingLoop } from "../../../../../src/adapters/inbound/scheduler/training-loop";
import type { Trainer } from "../../../../../src/application/trainer";
import { hasEnoughTrainingData } from "../../../../../src/domain/market-data/window-splitter";
import type { MarketDataBuffer } from "../../../../../src/domain/market-data-buffer";

const BTC = TradingSymbol.of("BTCUSDT");
const ETH = TradingSymbol.of("ETHUSDT");
const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const MAX_AGE = 15 * MINUTE;
const DAY = 24 * 60 * MINUTE;
const WINDOWING = {
	validationSplit: 0.2,
	testSplit: 0.15,
	walkForwardFolds: 1,
};

/** `count` one-minute candles, with a hole before index `gapAt`. */
const series = (count: number, gapAt = count) =>
	Array.from({ length: count }, (_, i) => {
		const timestamp = (i < gapAt ? i : i + 5) * MINUTE;
		return { timestamp, closeTimestamp: timestamp + MINUTE - 1 };
	});

describe("TrainingLoop", () => {
	let train: jest.Mock<(symbol: TradingSymbol) => Promise<any>>;
	let stopTraining: jest.Mock<() => Promise<void>>;
	let lastClose: Map<TradingSymbol, number | undefined>;
	let candleCount: number;
	let gapAt: number | undefined;
	let history: { loadWindow: jest.Mock<(...args: any[]) => Promise<any[]>> };
	let replaceCandles: jest.Mock<(...args: any[]) => void>;
	let loop: TrainingLoop;

	// start() fires the first cycle without awaiting it.
	const cycle = () => new Promise((resolve) => setImmediate(resolve));
	const runOnce = async (symbols: TradingSymbol[] = [BTC]) => {
		loop.start({ symbols, intervalMs: MINUTE, maxDataAgeMs: MAX_AGE });
		await cycle();
		await loop.stop();
	};

	beforeEach(() => {
		jest.clearAllMocks();
		jest.spyOn(Date, "now").mockReturnValue(NOW);
		train = jest.fn(async (..._args: any[]) => ({ success: true }) as any);
		stopTraining = jest.fn(async () => {});
		lastClose = new Map();
		candleCount = 1000;
		gapAt = undefined;
		history = { loadWindow: jest.fn(async () => [{ timestamp: 1 }]) };
		replaceCandles = jest.fn();
		const trainer = {
			train,
			isTraining: () => false,
			republishPending: async () => undefined,
			stopTraining,
		} as unknown as Trainer;
		const buffer = {
			getMaxSize: () => 1000,
			replaceCandles,
			getSymbolState: () => ({ candles: series(candleCount, gapAt) }),
			getLastCandleCloseTime: (symbol: TradingSymbol) => lastClose.get(symbol),
		} as unknown as MarketDataBuffer;
		loop = new TrainingLoop(trainer, buffer, history, WINDOWING);
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	it("trains a daily symbol once per bar, and keeps a Friday bar fresh on Sunday", async () => {
		lastClose.set(BTC, NOW - 2 * DAY);
		train.mockResolvedValue({ success: true } as never);
		loop = new TrainingLoop(
			{
				train,
				isTraining: () => false,
				republishPending: async () => undefined,
				stopTraining,
			} as unknown as Trainer,
			{
				getMaxSize: () => 1000,
				replaceCandles,
				getSymbolState: () => ({ candles: series(candleCount) }),
				getLastCandleCloseTime: (symbol: TradingSymbol) =>
					lastClose.get(symbol),
			} as unknown as MarketDataBuffer,
			history,
			WINDOWING,
			undefined,
			new Set([BTC])
		);
		await runOnce();
		await runOnce();
		expect(train).toHaveBeenCalledTimes(1);
		lastClose.set(BTC, NOW - DAY);
		await runOnce();
		expect(train).toHaveBeenCalledTimes(2);
	});

	it("FEATURE_SHARED_TRUNK trains the fresh symbols of the group in one session", async () => {
		lastClose.set(BTC, NOW - MINUTE);
		lastClose.set(ETH, NOW - MINUTE);
		const trainGroup = jest.fn(async (..._args: any[]) => ({ success: true }));
		const trainer = {
			train,
			trainGroup,
			isTraining: () => false,
			republishPending: async () => undefined,
			stopTraining,
		} as unknown as Trainer;
		const buffer = {
			getMaxSize: () => 1000,
			replaceCandles,
			getSymbolState: () => ({ candles: series(candleCount) }),
			getLastCandleCloseTime: (symbol: TradingSymbol) => lastClose.get(symbol),
		} as unknown as MarketDataBuffer;
		loop = new TrainingLoop(
			trainer,
			buffer,
			history,
			WINDOWING,
			undefined,
			new Set(),
			[BTC, ETH]
		);
		loop.start({
			symbols: [BTC, ETH],
			intervalMs: MINUTE,
			maxDataAgeMs: MAX_AGE,
		});
		await cycle();
		expect(trainGroup).toHaveBeenCalledWith([BTC, ETH]);
		expect(train).not.toHaveBeenCalled();
		await loop.stop();

		// Stopped while loading the rest of the group: no shared session either.
		// The scan now starts at ETH, so BTC is loaded after its stop check.
		trainGroup.mockClear();
		history.loadWindow.mockImplementation(async (symbol) => {
			if (symbol === BTC) {
				void loop.stop();
			}
			return [{ timestamp: 1 }];
		});
		loop.start({
			symbols: [BTC, ETH],
			intervalMs: MINUTE,
			maxDataAgeMs: MAX_AGE,
		});
		await cycle();
		expect(trainGroup).not.toHaveBeenCalled();
	});

	it("should read signals only for a mapped symbol and train without them when the read fails", async () => {
		lastClose.set(BTC, NOW - MINUTE);
		const signalHistory = {
			loadWindow: jest.fn<(...args: any[]) => Promise<any[]>>(async () => {
				throw new Error("404");
			}),
		};
		const setSignals = jest.fn();
		const buffer = {
			getMaxSize: () => 1000,
			replaceCandles,
			setSignals,
			signalKeys: [],
			getSymbolState: () => ({ candles: series(candleCount) }),
			getLastCandleCloseTime: (symbol: TradingSymbol) => lastClose.get(symbol),
		} as unknown as MarketDataBuffer;
		const trainer = {
			train,
			isTraining: () => false,
			republishPending: async () => undefined,
			stopTraining,
		} as unknown as Trainer;
		const signals = (assets: [TradingSymbol, string][]) => ({
			history: signalHistory,
			assets: new Map(assets),
			windowMs: DAY,
		});

		loop = new TrainingLoop(trainer, buffer, history, WINDOWING, signals([]));
		await runOnce();
		expect(signalHistory.loadWindow).not.toHaveBeenCalled();

		loop = new TrainingLoop(
			trainer,
			buffer,
			history,
			WINDOWING,
			signals([[BTC, "BTC"]])
		);
		await runOnce();
		expect(signalHistory.loadWindow).toHaveBeenCalledWith(
			"BTC",
			NOW - DAY,
			NOW
		);
		expect(setSignals).toHaveBeenCalledWith(BTC, []); // unreadable: no signal input
		expect(train).toHaveBeenCalledTimes(2);

		// More signals than a spread into Math.max accepts as arguments.
		const many = new Array(200_000).fill({
			dimension: "market",
			payload: {},
			observedAt: new Date(NOW).toISOString(),
		});
		signalHistory.loadWindow.mockResolvedValueOnce(many);
		await runOnce();
		expect(setSignals).toHaveBeenLastCalledWith(BTC, many);
	});

	it("should train a symbol whose newest candle is recent", async () => {
		lastClose.set(BTC, NOW - 2 * MINUTE);

		await runOnce();

		expect(train).toHaveBeenCalledWith(BTC);
		expect(MOCK_LOGGER.warn).not.toHaveBeenCalled();
	});

	it("should not train on stale data and warn once per outage", async () => {
		lastClose.set(BTC, NOW - MAX_AGE - 1);

		await runOnce();
		await runOnce();

		expect(train).not.toHaveBeenCalled();
		expect(MOCK_LOGGER.warn).toHaveBeenCalledTimes(1);
		expect(MOCK_LOGGER.warn).toHaveBeenCalledWith(
			"Market data is stale: training paused",
			{ context: { symbol: BTC, lastCandleClose: NOW - MAX_AGE - 1 } }
		);
	});

	it("should resume and log once when fresh data arrives again", async () => {
		lastClose.set(BTC, NOW - MAX_AGE - 1);
		await runOnce();

		lastClose.set(BTC, NOW - MINUTE);
		await runOnce();

		expect(train).toHaveBeenCalledWith(BTC);
		expect(MOCK_LOGGER.info).toHaveBeenCalledWith(
			"Market data is fresh again: training resumed",
			{ context: { symbol: BTC } }
		);
	});

	it("should skip a stale symbol and train the next fresh one", async () => {
		lastClose.set(BTC, NOW - MAX_AGE - 1);
		lastClose.set(ETH, NOW - MINUTE);

		await runOnce([BTC, ETH]);

		expect(train).toHaveBeenCalledTimes(1);
		expect(train).toHaveBeenCalledWith(ETH);
	});

	it("should train every fresh symbol in turn", async () => {
		lastClose.set(BTC, NOW - MINUTE);
		lastClose.set(ETH, NOW - MINUTE);

		for (let cycle = 0; cycle < 10; cycle++) {
			await runOnce([BTC, ETH]);
		}

		const trained = train.mock.calls.map(([symbol]) => symbol);
		expect(trained.filter((s) => s === BTC)).toHaveLength(5);
		expect(trained.filter((s) => s === ETH)).toHaveLength(5);
	});

	it("should still train the next symbol when the first one keeps failing", async () => {
		lastClose.set(BTC, NOW - MINUTE);
		lastClose.set(ETH, NOW - MINUTE);
		train.mockImplementation(async (symbol) => {
			if (symbol === BTC) {
				throw new Error("non-monotonic series");
			}
		});

		for (let cycle = 0; cycle < 4; cycle++) {
			await runOnce([BTC, ETH]);
		}

		expect(train).toHaveBeenCalledWith(ETH);
		expect(train.mock.calls.filter(([s]) => s === ETH)).toHaveLength(2);
		expect(MOCK_LOGGER.error).toHaveBeenCalledWith("Training cycle failed", {
			error: "non-monotonic series",
		});
	});

	it("should give a skipped symbol its turn once it is eligible again", async () => {
		lastClose.set(BTC, NOW - MAX_AGE - 1);
		lastClose.set(ETH, NOW - MINUTE);
		await runOnce([BTC, ETH]);

		lastClose.set(BTC, NOW - MINUTE);
		await runOnce([BTC, ETH]);

		expect(train.mock.calls.map(([s]) => s)).toEqual([ETH, BTC]);
	});

	it("should end the session in flight and stop scheduling on stop (ADR-0058)", async () => {
		jest.useFakeTimers({ now: NOW });
		try {
			lastClose.set(BTC, NOW - MINUTE);
			loop.start({ symbols: [BTC], intervalMs: MINUTE, maxDataAgeMs: MAX_AGE });
			await loop.stop();
			jest.advanceTimersByTime(5 * MINUTE);

			expect(stopTraining).toHaveBeenCalledTimes(1);
			expect(train).not.toHaveBeenCalled();
		} finally {
			jest.useRealTimers();
		}
	});

	it("should start no session from a cycle in flight at stop, and train again after a restart", async () => {
		lastClose.set(BTC, NOW - MINUTE);
		const config = {
			symbols: [BTC],
			intervalMs: MINUTE,
			maxDataAgeMs: MAX_AGE,
		};

		loop.start(config);
		await loop.stop();
		loop.start(config);
		await cycle();
		await loop.stop();

		// Once: the restarted cycle only, not the one stopped while loading.
		expect(train).toHaveBeenCalledTimes(1);
	});

	it("should train on the stored window ending now, not on the bus", async () => {
		lastClose.set(BTC, NOW - MINUTE);

		await runOnce();

		expect(history.loadWindow).toHaveBeenCalledWith(BTC, NOW, 1000);
		expect(replaceCandles).toHaveBeenCalledWith(BTC, [{ timestamp: 1 }]);
		expect(train).toHaveBeenCalledWith(BTC);
	});

	it("should skip a symbol whose stored candles cannot be read", async () => {
		lastClose.set(BTC, NOW - MINUTE);
		history.loadWindow.mockRejectedValue(new Error("scraper down"));

		await runOnce();

		expect(train).not.toHaveBeenCalled();
		expect(MOCK_LOGGER.error).toHaveBeenCalled();
	});

	it("should not train while a session is already running", async () => {
		lastClose.set(BTC, NOW - MINUTE);
		const republishPending = jest.fn(async () => undefined);
		const busy = new TrainingLoop(
			{
				train,
				isTraining: () => true,
				republishPending,
				stopTraining,
			} as unknown as Trainer,
			{
				getMaxSize: () => 1000,
				replaceCandles,
				getSymbolState: () => ({ candles: series(candleCount) }),
				getLastCandleCloseTime: (symbol: TradingSymbol) =>
					lastClose.get(symbol),
			} as unknown as MarketDataBuffer,
			history,
			WINDOWING
		);

		busy.start({ symbols: [BTC], intervalMs: MINUTE, maxDataAgeMs: MAX_AGE });
		await cycle();
		await busy.stop();

		expect(train).not.toHaveBeenCalled();
		expect(republishPending).toHaveBeenCalledTimes(1);
	});

	it("should call train() only when the validator would accept the series", async () => {
		lastClose.set(BTC, NOW - MINUTE);
		for (const count of [1, 12, 13, 14, 20, 100]) {
			candleCount = count;
			train.mockClear();
			await runOnce();
			expect(train.mock.calls.length === 1).toBe(
				hasEnoughTrainingData(count, 0.2, 1)
			);
		}
	});

	it("should follow the rule with walk-forward folds and a split other than 0.2", async () => {
		const windowing = {
			validationSplit: 0.99,
			testSplit: 0.15,
			walkForwardFolds: 5,
		};
		const trainer = {
			train,
			isTraining: () => false,
			republishPending: async () => undefined,
			stopTraining,
		} as unknown as Trainer;
		const buffer = {
			getMaxSize: () => 1000,
			replaceCandles,
			getSymbolState: () => ({ candles: series(candleCount) }),
			getLastCandleCloseTime: () => NOW - MINUTE,
		} as unknown as MarketDataBuffer;
		loop = new TrainingLoop(trainer, buffer, history, windowing);
		for (const count of [13, 14, 50, 100]) {
			candleCount = count;
			train.mockClear();
			await runOnce();
			expect(train.mock.calls.length === 1).toBe(
				hasEnoughTrainingData(count, 0.99, 5)
			);
		}
	});

	it("should not judge freshness while the buffer is still filling", async () => {
		candleCount = 10;

		await runOnce();
		await runOnce();

		expect(train).not.toHaveBeenCalled();
		expect(MOCK_LOGGER.warn.mock.calls).toEqual([
			[
				"Not enough contiguous candles: training paused",
				{ context: { symbol: BTC, contiguousCandles: 10 } },
			],
		]);
	});

	it("should still judge freshness of a series cut short by a gap", async () => {
		gapAt = 990;
		lastClose.set(BTC, NOW - MAX_AGE - 1);

		await runOnce();

		expect(train).not.toHaveBeenCalled();
		expect(MOCK_LOGGER.warn).toHaveBeenCalledWith(
			"Market data is stale: training paused",
			{ context: { symbol: BTC, lastCandleClose: NOW - MAX_AGE - 1 } }
		);
	});

	it("should skip a symbol cut short by a recent gap and train the next one", async () => {
		lastClose.set(BTC, NOW - MINUTE);
		lastClose.set(ETH, NOW - MINUTE);
		loop = new TrainingLoop(
			{
				train,
				isTraining: () => false,
				republishPending: async () => undefined,
				stopTraining,
			} as unknown as Trainer,
			{
				getMaxSize: () => 1000,
				replaceCandles,
				getSymbolState: (symbol: TradingSymbol) => ({
					candles: series(1000, symbol === BTC ? 990 : 1000),
				}),
				getLastCandleCloseTime: (symbol: TradingSymbol) =>
					lastClose.get(symbol),
			} as unknown as MarketDataBuffer,
			history,
			WINDOWING
		);

		await runOnce([BTC, ETH]);

		expect(train.mock.calls).toEqual([[ETH]]);
	});

	it("should log a refused session once, with its symbol and reason", async () => {
		lastClose.set(BTC, NOW - MINUTE);
		train.mockResolvedValue({
			success: false,
			symbol: BTC,
			error: new Error("duplicated timestamps"),
		});

		await runOnce();
		await runOnce();

		expect(MOCK_LOGGER.warn.mock.calls).toEqual([
			[
				"Training refused or failed",
				{ context: { symbol: BTC }, error: "duplicated timestamps" },
			],
		]);
	});
});
