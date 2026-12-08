import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";

jest.mock("@trading-model/contracts/logger-registry", () => ({
	getLogger: () => ({ warn: jest.fn(), error: jest.fn() }),
}));

import {
	jsonQuarantineStore,
	SourceQuarantine,
	startAfterRestore,
} from "../../../src/application/source-quarantine";

describe("SourceQuarantine with a store", () => {
	it("saves a ban and reopens it in a new process until its deadline", async () => {
		let saved: Record<string, number> = {};
		const store = {
			load: async () => saved,
			save: jest.fn(async (until: Record<string, number>) => {
				saved = until;
			}),
		};
		let now = 1_000;
		const first = new SourceQuarantine(5_000, 1, () => now, store);
		first.fail("binance", 60_000);
		await new Promise(setImmediate);
		expect(saved).toEqual({ binance: 61_000 });

		const restarted = new SourceQuarantine(5_000, 1, () => now, store);
		await restarted.restore();
		expect(restarted.isOpen("binance")).toBe(true);
		now = 61_001;
		expect(restarted.isOpen("binance")).toBe(false);
	});
});

describe("startAfterRestore", () => {
	const restore = jest.fn<() => Promise<void>>();

	beforeEach(() => {
		restore.mockReset();
		jest.useFakeTimers();
	});
	afterEach(() => {
		jest.useRealTimers();
	});

	it("starts the cron only after restore resolves, retrying a failed read", async () => {
		restore.mockRejectedValueOnce(new Error("lease get failed"));
		const cron = { start: jest.fn(), stop: jest.fn(async () => undefined) };
		const scheduler = startAfterRestore(cron, restore);

		scheduler.start();
		await jest.advanceTimersByTimeAsync(0);
		expect(restore).toHaveBeenCalledTimes(1);
		expect(cron.start).not.toHaveBeenCalled();

		await jest.advanceTimersByTimeAsync(2000);
		expect(restore).toHaveBeenCalledTimes(2);
		expect(cron.start).toHaveBeenCalledTimes(1);
	});

	it("does not start the cron when stopped before restore ends", async () => {
		restore.mockRejectedValueOnce(new Error("lease get failed"));
		const cron = { start: jest.fn(), stop: jest.fn(async () => undefined) };
		const scheduler = startAfterRestore(cron, restore);

		scheduler.start();
		await jest.advanceTimersByTimeAsync(0);
		await scheduler.stop();
		await jest.advanceTimersByTimeAsync(5000);

		expect(cron.start).not.toHaveBeenCalled();
	});

	it("starts the cron once when stopped and started again during restore", async () => {
		restore.mockRejectedValueOnce(new Error("lease get failed"));
		const cron = { start: jest.fn(), stop: jest.fn(async () => undefined) };
		const scheduler = startAfterRestore(cron, restore);

		scheduler.start();
		await jest.advanceTimersByTimeAsync(0);
		await scheduler.stop();
		scheduler.start();
		await jest.advanceTimersByTimeAsync(5000);

		expect(cron.start).toHaveBeenCalledTimes(1);
	});

	it("starts the cron on an unreadable saved value, which the next save rewrites", async () => {
		const value = {
			get: async () => "not json",
			set: jest.fn(async (_value: string) => undefined),
		};
		const quarantine = new SourceQuarantine(
			5_000,
			1,
			() => 1_000,
			jsonQuarantineStore(value)
		);
		const cron = { start: jest.fn(), stop: jest.fn(async () => undefined) };

		startAfterRestore(cron, () => quarantine.restore()).start();
		await jest.advanceTimersByTimeAsync(0);
		expect(cron.start).toHaveBeenCalledTimes(1);

		quarantine.fail("binance", 60_000);
		await Promise.resolve();
		expect(value.set).toHaveBeenCalledWith('{"binance":61000}');
	});
});
