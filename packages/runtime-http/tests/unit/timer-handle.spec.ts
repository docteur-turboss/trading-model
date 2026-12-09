import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import type { DurationMs } from "@trading-model/primitives/primitives";
import { TimerHandle } from "../../src/timer-handle";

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
});
