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
import { hasEnoughTrainingData } from "../../../../../src/domain/market-data/window-splitter";

const BTC = TradingSymbol.of("BTCUSDT");
const ETH = TradingSymbol.of("ETHUSDT");
const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const MAX_AGE = 15 * MINUTE;
const DAY = 24 * 60 * MINUTE;
const STALE = NOW - MAX_AGE - 1;
const STALE_WARNING = [
	"Market data is stale: training paused",
	{ context: { symbol: BTC, lastCandleClose: STALE } },
] as const;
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
	let train: jest.Mock<(...args: any[]) => any>;
	let stopTraining: jest.Mock<(...args: any[]) => any>;
	let lastClose: Map<TradingSymbol, number | undefined>;
	let candleCount: number;
	let gapAt: number | undefined;
	let history: {
		loadWindow: jest.Mock<(...args: any[]) => any>;
		newestClose: jest.Mock<(...args: any[]) => any>;
	};
	let replaceCandles: jest.Mock<(...args: any[]) => any>;
	let loop: TrainingLoop;

	function makeLoop({
		trainer = {},
		buffer = {},
		windowing = WINDOWING,
		signals = undefined as unknown,
		daily = undefined as Set<TradingSymbol> | undefined,
		group = undefined as TradingSymbol[] | undefined,
	} = {}) {
		loop = new TrainingLoop({
			trainer: {
				train,
				isTraining: () => false,
				republishPending: async () => undefined,
				stopTraining,
				...trainer,
			} as never,
			dataBuffer: {
				getMaxSize: () => 1000,
				replaceCandles,
				getSymbolState: () => ({ candles: series(candleCount, gapAt) }),
				getLastCandleCloseTime: (symbol: TradingSymbol) =>
					lastClose.get(symbol),
				...buffer,
			} as never,
			history: history as never,
			windowing,
			signals: signals as never,
			daily,
			sharedTrunk: group,
		});
	}

	const config = (symbols = [BTC]) => ({
		symbols,
		intervalMs: MINUTE,
		maxDataAgeMs: MAX_AGE,
	});
	// start() fires the first cycle without awaiting it.
	const cycle = () => new Promise((resolve) => setImmediate(resolve));
	const runOnce = async (symbols = [BTC]) => {
		loop.start(config(symbols));
		await cycle();
		await loop.stop();
	};
	const fresh = (...symbols: TradingSymbol[]) => {
		for (const symbol of symbols) {
			lastClose.set(symbol, NOW - MINUTE);
		}
	};
	const trained = () => train.mock.calls.map(([symbol]) => symbol);

	beforeEach(() => {
		jest.clearAllMocks();
		jest.spyOn(Date, "now").mockReturnValue(NOW);
		train = jest.fn(async () => ({ success: true }));
		stopTraining = jest.fn(async () => {});
		lastClose = new Map();
		candleCount = 1000;
		gapAt = undefined;
		history = {
			loadWindow: jest.fn(async () => [{ timestamp: 1 }]),
			newestClose: jest.fn(async () => NOW - MINUTE),
		};
		replaceCandles = jest.fn();
		makeLoop();
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	it("trains a daily symbol once per bar, and keeps a Friday bar fresh on Sunday", async () => {
		lastClose.set(BTC, NOW - 2 * DAY);
		makeLoop({ daily: new Set([BTC]) });
		await runOnce();
		await runOnce();
		expect(train).toHaveBeenCalledTimes(1);
		lastClose.set(BTC, NOW - DAY);
		await runOnce();
		expect(train).toHaveBeenCalledTimes(2);
	});

	it("a late symbol costs one light read, not its full window", async () => {
		history.newestClose.mockResolvedValue(undefined);
		lastClose.set(BTC, NOW - 180 * MINUTE);
		await runOnce();
		expect(history.newestClose).toHaveBeenCalledTimes(1);
		expect(history.loadWindow).not.toHaveBeenCalled();
		expect(train).not.toHaveBeenCalled();
	});

	it("a late symbol with an empty buffer still loads its window (staleness alert)", async () => {
		history.newestClose.mockResolvedValue(undefined);
		await runOnce();
		expect(history.loadWindow).toHaveBeenCalled();
	});

	it("FEATURE_SHARED_TRUNK trains the fresh symbols of the group in one session", async () => {
		fresh(BTC, ETH);
		const trainGroup = jest.fn(async (..._args: any[]) => ({ success: true }));
		makeLoop({ trainer: { trainGroup }, group: [BTC, ETH] });
		loop.start(config([BTC, ETH]));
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
		loop.start(config([BTC, ETH]));
		await cycle();
		expect(trainGroup).not.toHaveBeenCalled();
	});

	it("should read signals only for a mapped symbol and train without them when the read fails", async () => {
		fresh(BTC);
		const signalHistory = {
			loadWindow: jest.fn<(...args: any[]) => any>(async () => {
				throw new Error("404");
			}),
		};
		const setSignals = jest.fn();
		const withAssets = (assets: [TradingSymbol, string][]) =>
			makeLoop({
				buffer: { setSignals, signalKeys: [] },
				signals: {
					history: signalHistory,
					assets: new Map(assets),
					windowMs: DAY,
				},
			});

		withAssets([]);
		await runOnce();
		expect(signalHistory.loadWindow).not.toHaveBeenCalled();

		withAssets([[BTC, "BTC"]]);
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
		expect(setSignals).toHaveBeenLastCalledWith(BTC, many, {
			assetId: "BTC",
			from: NOW - DAY,
		});
	});

	it("should train on the stored window ending now, not on the bus", async () => {
		fresh(BTC);

		await runOnce();

		expect(history.loadWindow).toHaveBeenCalledWith(BTC, NOW, 1000);
		expect(replaceCandles).toHaveBeenCalledWith(BTC, [{ timestamp: 1 }]);
		expect(train).toHaveBeenCalledWith(BTC);
		expect(MOCK_LOGGER.warn).not.toHaveBeenCalled();
	});

	it("should warn once per outage of stale data, then resume and log once when fresh", async () => {
		lastClose.set(BTC, STALE);
		await runOnce();
		await runOnce();
		expect(train).not.toHaveBeenCalled();
		expect(MOCK_LOGGER.warn.mock.calls).toEqual([STALE_WARNING]);

		fresh(BTC);
		await runOnce();

		expect(train).toHaveBeenCalledWith(BTC);
		expect(MOCK_LOGGER.info).toHaveBeenCalledWith(
			"Market data is fresh again: training resumed",
			{ context: { symbol: BTC } }
		);
	});

	it("should still train the next symbol when the first one keeps failing", async () => {
		fresh(BTC, ETH);
		train.mockImplementation(async (symbol) => {
			if (symbol === BTC) {
				throw new Error("non-monotonic series");
			}
		});

		for (let i = 0; i < 4; i++) {
			await runOnce([BTC, ETH]);
		}

		expect(trained().filter((s) => s === ETH)).toHaveLength(2);
		expect(MOCK_LOGGER.error).toHaveBeenCalledWith("Training cycle failed", {
			error: "non-monotonic series",
		});
	});

	it("should end the session in flight and stop scheduling on stop (ADR-0044)", async () => {
		jest.useFakeTimers({ now: NOW });
		try {
			fresh(BTC);
			loop.start(config());
			await loop.stop();
			jest.advanceTimersByTime(5 * MINUTE);

			expect(stopTraining).toHaveBeenCalledTimes(1);
			expect(train).not.toHaveBeenCalled();
		} finally {
			jest.useRealTimers();
		}
	});

	it("should start no session from a cycle in flight at stop, and train again after a restart", async () => {
		fresh(BTC);

		loop.start(config());
		await loop.stop();
		await runOnce();

		// Once: the restarted cycle only, not the one stopped while loading.
		expect(train).toHaveBeenCalledTimes(1);
	});

	it("should skip a symbol whose stored candles cannot be read", async () => {
		fresh(BTC);
		history.loadWindow.mockRejectedValue(new Error("scraper down"));

		await runOnce();

		expect(train).not.toHaveBeenCalled();
		expect(MOCK_LOGGER.error).toHaveBeenCalled();
	});

	it("should read the stored candles again a minute after a failed read, not at the next interval", async () => {
		jest.useFakeTimers({ now: NOW });
		try {
			fresh(BTC);
			history.loadWindow.mockRejectedValueOnce(new Error("scraper down"));
			loop.start({ ...config(), intervalMs: 240 * MINUTE });
			await jest.advanceTimersByTimeAsync(0);
			expect(train).not.toHaveBeenCalled();

			await jest.advanceTimersByTimeAsync(MINUTE);

			expect(train).toHaveBeenCalledTimes(1);
			await loop.stop();
		} finally {
			jest.useRealTimers();
		}
	});

	it("should not train while a session is already running", async () => {
		fresh(BTC);
		const republishPending = jest.fn(async () => undefined);
		makeLoop({ trainer: { isTraining: () => true, republishPending } });

		await runOnce();

		expect(train).not.toHaveBeenCalled();
		expect(republishPending).toHaveBeenCalledTimes(1);
	});

	it("should call train() only when the validator accepts the series under its windowing", async () => {
		const windowing = {
			validationSplit: 0.99,
			testSplit: 0.15,
			walkForwardFolds: 5,
		};
		fresh(BTC);
		makeLoop({ windowing });
		for (const count of [13, 14, 50, 100]) {
			candleCount = count;
			train.mockClear();
			await runOnce();
			expect(train.mock.calls.length === 1).toBe(
				hasEnoughTrainingData(
					count,
					windowing.validationSplit,
					windowing.walkForwardFolds
				)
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
		lastClose.set(BTC, STALE);

		await runOnce();

		expect(train).not.toHaveBeenCalled();
		expect(MOCK_LOGGER.warn).toHaveBeenCalledWith(...STALE_WARNING);
	});

	it("should skip a symbol cut short by a recent gap and train the next one", async () => {
		fresh(BTC, ETH);
		makeLoop({
			buffer: {
				getSymbolState: (symbol: TradingSymbol) => ({
					candles: series(1000, symbol === BTC ? 990 : 1000),
				}),
			},
		});

		await runOnce([BTC, ETH]);

		expect(train.mock.calls).toEqual([[ETH]]);
	});

	it("should log a refused session once, with its symbol and reason", async () => {
		fresh(BTC);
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
