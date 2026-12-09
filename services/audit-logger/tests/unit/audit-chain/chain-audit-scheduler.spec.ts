import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { DurationMs } from "@trading-model/primitives/primitives";
import { ChainAuditScheduler } from "../../../src/application/audit-chain/chain-audit-scheduler";

const schedulerOf = (runCycle: () => Promise<unknown>, intervalMs = 1000) =>
	new ChainAuditScheduler({ runCycle }, DurationMs.of(intervalMs));

describe("ChainAuditScheduler", () => {
	afterEach(() => {
		jest.useRealTimers();
	});

	it("runs one cycle at a time", async () => {
		let release: () => void = () => undefined;
		const runCycle = jest.fn(
			() =>
				new Promise<void>((resolve) => {
					release = resolve;
				})
		);
		const scheduler = schedulerOf(runCycle);

		const first = scheduler.runOnce();
		const second = scheduler.runOnce();
		release();
		await Promise.all([first, second]);
		const third = scheduler.runOnce();
		release();
		await third;

		expect(first).toBe(second);
		expect(runCycle).toHaveBeenCalledTimes(2);
	});

	it("survives a failing cycle", async () => {
		const scheduler = schedulerOf(() =>
			Promise.reject(new Error("mongo down"))
		);

		await expect(scheduler.runOnce()).resolves.toBeUndefined();
	});

	it("runs shortly after start, then every interval, until stopped", async () => {
		jest.useFakeTimers();
		const runCycle = jest.fn((..._args: any[]) => Promise.resolve());
		const scheduler = schedulerOf(runCycle, 60_000);

		scheduler.start();
		await jest.advanceTimersByTimeAsync(5000);
		expect(runCycle).toHaveBeenCalledTimes(1);
		await jest.advanceTimersByTimeAsync(60_000);
		expect(runCycle).toHaveBeenCalledTimes(2);

		scheduler.stop();
		await jest.advanceTimersByTimeAsync(120_000);
		expect(runCycle).toHaveBeenCalledTimes(2);
	});
});
