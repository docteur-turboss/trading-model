import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const STOP = jest.fn<(...args: any[]) => any>();
const MOCK_SCHEDULE = jest.fn<(...args: any[]) => any>(() => ({ stop: STOP }));
jest.mock("node-cron", () => ({ schedule: MOCK_SCHEDULE }));

const MOCK_LOGGER = {
	warn: jest.fn<(...args: any[]) => any>(),
	error: jest.fn<(...args: any[]) => any>(),
};
jest.mock("@trading-model/runtime-http/logger", () => ({
	logger: MOCK_LOGGER,
}));

import { SignalCronScheduler } from "../../../../../src/adapters/inbound/cron/signal.cron";
import type { Source } from "../../../../../src/domain/signals";

/** The scheduler reads only the id and the schedule of a source. */
const source = (id: string, schedule: string) => ({ id, schedule }) as Source;

const FAST = source("fast", "*/5 * * * *");
const SLOW = source("slow", "17 */6 * * *");

/** The tick handler node-cron got for the nth source. */
function tick(index: number): () => Promise<void> {
	return MOCK_SCHEDULE.mock.calls[index][1] as () => Promise<void>;
}

describe("SignalCronScheduler", () => {
	/** Ends every collection in progress. */
	let pending: (() => void)[] = [];
	const release = () => {
		for (const resolve of pending.splice(0)) {
			resolve();
		}
	};
	const collect = jest.fn<(s: Source, signal?: AbortSignal) => Promise<void>>();

	beforeEach(() => {
		jest.clearAllMocks();
		pending = [];
		collect.mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					pending.push(resolve);
				})
		);
	});

	it("skips a tick while the previous collection of the source runs, not the other sources", async () => {
		new SignalCronScheduler([FAST, SLOW], { collect }).start();

		const first = tick(0)();
		await tick(0)();
		void tick(1)();

		expect(collect.mock.calls.map(([s]) => s.id)).toEqual(["fast", "slow"]);
		expect(MOCK_LOGGER.warn).toHaveBeenCalledWith(
			"Previous signal collection still running: tick skipped",
			{ source: "fast" }
		);
		release();
		await first;
	});

	it("abandons a collection past 3 periods and runs the next tick", async () => {
		jest.useFakeTimers();
		try {
			new SignalCronScheduler([FAST], { collect }).start();
			void tick(0)();
			const stuck = collect.mock.calls[0][1] as AbortSignal;

			jest.advanceTimersByTime(15 * 60_000);
			void tick(0)();

			expect(stuck.aborted).toBe(true);
			expect(collect).toHaveBeenCalledTimes(2);
			release();
		} finally {
			jest.useRealTimers();
		}
	});

	it("stops the tasks, then waits for the collections in progress", async () => {
		const scheduler = new SignalCronScheduler([FAST], { collect });
		scheduler.start();
		void tick(0)();

		let stopped = false;
		const stopping = scheduler.stop().then(() => {
			stopped = true;
		});
		await Promise.resolve();

		expect(STOP).toHaveBeenCalled();
		expect(stopped).toBe(false);
		release();
		await stopping;
		expect(stopped).toBe(true);
	});
});
