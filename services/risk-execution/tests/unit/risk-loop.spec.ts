import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import { DurationMs } from "@trading-model/primitives/primitives";
import { startRiskLoop } from "../../src/application/risk-loop";
import {
	RISK_DAILY_LOSS,
	RISK_DRAWDOWN_RATIO,
	RISK_EQUITY,
	RISK_EXPOSURE_RATIO,
	RISK_FEES,
	RISK_KILL_SWITCH,
	RISK_LEDGER_DAYS,
	RISK_MARKET_DATA_AGE_SECONDS,
	RISK_MODEL_DRAWDOWN_RATIO,
	RISK_MODEL_PNL,
	RISK_OPEN_ORDERS,
	RISK_RECONCILIATION_MISMATCH,
	RISK_TICK_FAILURES,
} from "../../src/config/metrics";

const series = async (metric: { get(): Promise<{ values: unknown[] }> }) =>
	(await metric.get()).values;
const values = async (metric: Parameters<typeof series>[0]) =>
	((await series(metric)) as { value: number }[]).map(({ value }) => value);

describe("startRiskLoop", () => {
	const initial = {
		killSwitch: { global: true, symbols: { BTCUSDT: {} } },
		mismatch: true,
		exposureRatio: 0.2,
		dailyLoss: 30,
		equity: 1000,
		drawdownRatio: 0.4,
		days: 3.5,
		fees: 12,
		openOrders: 5,
		models: [
			{ symbol: "BTCUSDT", version: "v1", pnl: -5, drawdownRatio: 0.01 },
		],
		oldestPriceAgeSeconds: 6,
	};
	let snapshot = initial;
	const status = jest.fn<(...args: any[]) => any>(() => snapshot);
	const tick = jest.fn<() => Promise<void>>();
	const replay = jest.fn();
	const idle = jest.fn<() => Promise<void>>(async () => {});
	const outboxIdle = jest.fn<() => Promise<void>>(async () => {});
	let stop: () => Promise<void>;

	beforeEach(() => {
		jest.useFakeTimers();
		jest.clearAllMocks();
		snapshot = initial;
		RISK_TICK_FAILURES.reset();
		stop = startRiskLoop({
			risk: { status, tick, idle },
			outbox: { replay, idle: outboxIdle },
			mode: "paper",
			intervalMs: DurationMs.of(1000),
		});
	});

	afterEach(async () => {
		await stop();
		jest.useRealTimers();
	});

	it("publishes the gauges under their labels at start", async () => {
		const mode = "paper";
		expect(await series(RISK_KILL_SWITCH)).toMatchObject([
			{ labels: { mode, scope: "global" }, value: 1 },
			{ labels: { mode, scope: "symbol" }, value: 1 },
		]);
		const model = { mode, symbol: "BTCUSDT", model_version: "v1" };
		for (const [metric, value, labels] of [
			[RISK_RECONCILIATION_MISMATCH, 1],
			[RISK_EXPOSURE_RATIO, 0.2],
			[RISK_DAILY_LOSS, 30],
			[RISK_EQUITY, 1000],
			[RISK_DRAWDOWN_RATIO, 0.4],
			[RISK_MODEL_PNL, -5, model],
			[RISK_MODEL_DRAWDOWN_RATIO, 0.01, model],
			[RISK_LEDGER_DAYS, 3.5],
			[RISK_FEES, 12],
			[RISK_OPEN_ORDERS, 5],
			[RISK_MARKET_DATA_AGE_SECONDS, 6],
			[RISK_TICK_FAILURES, 0],
		] as const) {
			expect(await series(metric)).toMatchObject([
				{ labels: labels ?? { mode }, value },
			]);
		}
		expect(tick).not.toHaveBeenCalled();
	});

	it("clears the symbol switch and the models that are gone", async () => {
		snapshot = {
			...initial,
			killSwitch: { global: false, symbols: {} as never },
			models: [],
		};
		await jest.advanceTimersByTimeAsync(1000);

		expect(await values(RISK_KILL_SWITCH)).toEqual([0, 0]);
		expect(await values(RISK_MODEL_PNL)).toEqual([]);
		expect(await values(RISK_MODEL_DRAWDOWN_RATIO)).toEqual([]);
	});

	it("replays the outbox then ticks at each interval", async () => {
		await jest.advanceTimersByTimeAsync(2000);

		expect(replay).toHaveBeenCalledTimes(2);
		expect(tick).toHaveBeenCalledTimes(2);
		expect(replay.mock.invocationCallOrder[0]).toBeLessThan(
			tick.mock.invocationCallOrder[0]
		);
	});

	it("counts a failed tick and still republishes the gauges", async () => {
		tick.mockImplementationOnce(async () => {
			snapshot = { ...snapshot, equity: 900 };
			throw new Error("state write failed");
		});

		await jest.advanceTimersByTimeAsync(1000);

		expect(await values(RISK_TICK_FAILURES)).toEqual([1]);
		expect(await values(RISK_EQUITY)).toEqual([900]);
	});

	it("computes the market data age at each scrape, even while a tick never ends", async () => {
		tick.mockImplementationOnce(() => new Promise<void>(() => {}));
		await jest.advanceTimersByTimeAsync(1000);
		snapshot = { ...snapshot, oldestPriceAgeSeconds: 99 };

		expect(await values(RISK_MARKET_DATA_AGE_SECONDS)).toEqual([99]);
	});

	it("stops the interval, then waits for the order queue before the outbox", async () => {
		let release = () => {};
		idle.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					release = resolve;
				})
		);
		const stopped = stop();
		expect(outboxIdle).not.toHaveBeenCalled();
		release();
		await stopped;
		expect(outboxIdle).toHaveBeenCalledTimes(1);

		await jest.advanceTimersByTimeAsync(5000);

		expect(tick).not.toHaveBeenCalled();
		expect(replay).not.toHaveBeenCalled();
	});
});
