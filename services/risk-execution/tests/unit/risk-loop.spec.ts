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
	RISK_KILL_SWITCH,
	RISK_MARKET_DATA_AGE_SECONDS,
	RISK_MODEL_DRAWDOWN_RATIO,
	RISK_MODEL_PNL,
	RISK_OPEN_ORDERS,
	RISK_RECONCILIATION_MISMATCH,
	RISK_TICK_FAILURES,
} from "../../src/config/metrics";

const values = async (metric: {
	get(): Promise<{ values: { value: number }[] }>;
}) => (await metric.get()).values.map(({ value }) => value);

describe("startRiskLoop", () => {
	let snapshot = {
		killSwitch: { global: true, symbols: { BTCUSDT: {} } },
		mismatch: true,
		exposureRatio: 0.2,
		dailyLoss: 30,
		equity: 1000,
		drawdownRatio: 0.4,
		openOrders: 5,
		models: [
			{ symbol: "BTCUSDT", version: "v1", pnl: -5, drawdownRatio: 0.01 },
		],
		oldestPriceAgeSeconds: 6,
	};
	const status = jest.fn<(...args: any[]) => any>(() => snapshot);
	const tick = jest.fn<(...args: any[]) => any>();
	const replay = jest.fn<(...args: any[]) => any>();
	const idle = jest.fn<() => Promise<void>>(async () => {});
	const outboxIdle = jest.fn<() => Promise<void>>(async () => {});
	let stop: () => Promise<void>;

	beforeEach(() => {
		jest.useFakeTimers();
		jest.clearAllMocks();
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

	it("publishes the gauges at start", async () => {
		expect(await values(RISK_KILL_SWITCH)).toEqual([1, 1]);
		expect(await values(RISK_RECONCILIATION_MISMATCH)).toEqual([1]);
		expect(await values(RISK_EXPOSURE_RATIO)).toEqual([0.2]);
		expect(await values(RISK_DAILY_LOSS)).toEqual([30]);
		expect(await values(RISK_EQUITY)).toEqual([1000]);
		expect(await values(RISK_DRAWDOWN_RATIO)).toEqual([0.4]);
		expect(await values(RISK_MODEL_PNL)).toEqual([-5]);
		expect(await values(RISK_MODEL_DRAWDOWN_RATIO)).toEqual([0.01]);
		expect(await values(RISK_OPEN_ORDERS)).toEqual([5]);
		expect(await values(RISK_MARKET_DATA_AGE_SECONDS)).toEqual([6]);
		expect(await values(RISK_TICK_FAILURES)).toEqual([0]);
		expect(tick).not.toHaveBeenCalled();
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
