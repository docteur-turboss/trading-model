import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import { DurationMs } from "@trading-model/primitives/primitives";
import { withTimeout } from "../../src/retry";

beforeEach(() => {
	jest.useFakeTimers();
});

afterEach(() => {
	jest.useRealTimers();
});

describe("withTimeout", () => {
	it("should resolve if promise completes before timeout", async () => {
		const promise = Promise.resolve("ok");
		const result = await withTimeout(promise, DurationMs.of(1000));
		expect(result).toBe("ok");
		expect(jest.getTimerCount()).toBe(0);
	});

	it.each([
		[undefined, "Operation timed out"],
		["Custom timeout", "Custom timeout"],
	])("should reject a slow promise (message %p)", async (message, expected) => {
		const slow = new Promise<string>(() => {});
		const promise = withTimeout(slow, DurationMs.of(100), message);
		jest.advanceTimersByTime(200);
		await expect(promise).rejects.toThrow(expected);
	});
});
