import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import type { DurationMs } from "@trading-model/primitives/primitives";
import { startJobLoop, TimerHandle } from "../../src/timer-handle";

describe("TimerHandle", () => {
	beforeEach(() => {
		jest.useFakeTimers();
	});
	afterEach(() => {
		jest.useRealTimers();
	});

	it.each(["startInterval", "startTimeout"] as const)(
		"runs from %s until stop",
		(start) => {
			const handle = new TimerHandle();
			const tick = jest.fn<(...args: any[]) => any>();
			handle[start](tick, 1000 as DurationMs);
			jest.advanceTimersByTime(1000);
			expect(tick).toHaveBeenCalledTimes(1);
			handle.stop();
			jest.advanceTimersByTime(5000);
			expect(tick).toHaveBeenCalledTimes(1);
		}
	);

	it("startJobLoop runs once at a time, survives a failed run and stops after the run in flight", async () => {
		let fail: (error: Error) => void = () => {};
		const job = jest.fn(
			() =>
				new Promise<void>((_resolve, reject) => {
					fail = reject;
				})
		);
		const onError = jest.fn();
		const stop = startJobLoop(
			"job",
			job,
			10 as DurationMs,
			onError,
			5 as DurationMs
		);
		await jest.advanceTimersByTimeAsync(5);
		expect(job).toHaveBeenCalledTimes(1);
		await jest.advanceTimersByTimeAsync(30);
		expect(job).toHaveBeenCalledTimes(1);

		fail(new Error("down"));
		await jest.advanceTimersByTimeAsync(10);
		expect(onError).toHaveBeenCalledTimes(1);
		expect(job).toHaveBeenCalledTimes(2);

		let stopped = false;
		void stop().then(() => {
			stopped = true;
		});
		await jest.advanceTimersByTimeAsync(0);
		expect(stopped).toBe(false);
		fail(new Error("down"));
		await jest.advanceTimersByTimeAsync(30);
		expect(stopped).toBe(true);
		expect(job).toHaveBeenCalledTimes(2);
	});
});
