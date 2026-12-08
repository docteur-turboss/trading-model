import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import { DurationMs } from "@trading-model/primitives/primitives";
import { retryWithBackoff, withTimeout } from "../../src/retry";

beforeEach(() => {
	jest.useFakeTimers();
});

afterEach(() => {
	jest.useRealTimers();
});

describe("retryWithBackoff", () => {
	it("should return result on first success", async () => {
		const fn = jest.fn<() => Promise<string>>().mockResolvedValue("ok");
		const promise = retryWithBackoff(fn, { maxRetries: 3 });

		await jest.advanceTimersByTimeAsync(1);
		const result = await promise;

		expect(result.result).toBe("ok");
		expect(result.attempts).toBe(1);
		expect(result.lastError).toBeNull();
	});

	it("should wait one base delay (±20%) before the first retry", async () => {
		const fn = jest
			.fn<() => Promise<string>>()
			.mockRejectedValueOnce(new Error("fail1"))
			.mockResolvedValue("ok");
		const promise = retryWithBackoff(fn, {
			maxRetries: 2,
			baseDelayMs: DurationMs.of(1000),
		});

		await jest.advanceTimersByTimeAsync(799);
		expect(fn).toHaveBeenCalledTimes(1);
		await jest.advanceTimersByTimeAsync(401);
		expect(fn).toHaveBeenCalledTimes(2);
		await promise;
	});

	it("should retry on failure and eventually succeed", async () => {
		const fn = jest
			.fn<() => Promise<string>>()
			.mockRejectedValueOnce(new Error("fail1"))
			.mockRejectedValueOnce(new Error("fail2"))
			.mockResolvedValue("ok");

		const promise = retryWithBackoff(fn, {
			maxRetries: 3,
			baseDelayMs: DurationMs.of(10),
		});

		await jest.advanceTimersByTimeAsync(1000);
		const result = await promise;

		expect(result.result).toBe("ok");
		expect(result.attempts).toBe(3);
		expect(fn).toHaveBeenCalledTimes(3);
	});

	it("should return last error after all retries exhausted", async () => {
		const error = new Error("persistent");
		const fn = jest.fn<() => Promise<string>>().mockRejectedValue(error);

		const promise = retryWithBackoff(fn, {
			maxRetries: 2,
			baseDelayMs: DurationMs.of(10),
		});

		await jest.advanceTimersByTimeAsync(1000);
		const result = await promise;

		expect(result.result).toBeNull();
		expect(result.lastError).toBe(error);
		expect(result.attempts).toBe(2);
	});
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
