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
			expect(handle.isRunning).toBe(false);
			handle[start](jest.fn<(...args: any[]) => any>(), 1000 as DurationMs);
			expect(handle.isRunning).toBe(true);
			handle.stop();
			expect(handle.isRunning).toBe(false);
		}
	);
});
