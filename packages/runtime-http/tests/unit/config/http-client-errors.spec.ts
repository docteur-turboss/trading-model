import { describe, expect, it, jest } from "@jest/globals";
import {
	computeRetryDelay,
	createHttpClientError,
	createHttpClientTimeoutError,
	DEFAULT_RETRY_COUNT,
	isRetryableStatus,
} from "@trading-model/runtime-http/http-client-errors";

describe("HttpClientError", () => {
	it("should create error with message", () => {
		const err = createHttpClientError("test error");
		expect(err.message).toBe("test error");
		expect(err.code).toBe("HttpClientError");
		expect(err.name).toBe("HttpClientError");
		expect(err.statusCode).toBeUndefined();
	});

	it("should create error with status code", () => {
		const err = createHttpClientError("not found", 404 as never);
		expect(err.message).toBe("not found");
		expect(err.statusCode).toBe(404);
	});
});

describe("HttpClientTimeoutError", () => {
	it("should create timeout error with message and timeoutMs", () => {
		const err = createHttpClientTimeoutError("timed out", 5000);
		expect(err.message).toBe("timed out");
		expect(err.timeoutMs).toBe(5000);
		expect(err.code).toBe("HttpClientTimeoutError");
		expect(err.name).toBe("HttpClientTimeoutError");
	});
});

describe("isRetryableStatus", () => {
	it("should return true for 5xx status codes", () => {
		expect(isRetryableStatus(500)).toBe(true);
		expect(isRetryableStatus(502)).toBe(true);
		expect(isRetryableStatus(503)).toBe(true);
	});

	it("should return true for 429", () => {
		expect(isRetryableStatus(429)).toBe(true);
	});

	it("should return false for 4xx non-retryable", () => {
		expect(isRetryableStatus(400)).toBe(false);
		expect(isRetryableStatus(404)).toBe(false);
		expect(isRetryableStatus(403)).toBe(false);
	});

	it("should return false for 2xx", () => {
		expect(isRetryableStatus(200)).toBe(false);
	});
});

describe("computeRetryDelay", () => {
	it("should return a delay value", () => {
		const delay = computeRetryDelay(1);
		expect(delay).toBeGreaterThanOrEqual(0);
	});

	it("should add jitter by default", () => {
		const random = jest.spyOn(Math, "random").mockReturnValue(0.5);
		expect(computeRetryDelay(1)).toBe(400);
		random.mockRestore();
	});
});

describe("DEFAULT_RETRY_COUNT", () => {
	it("should be 3", () => {
		expect(DEFAULT_RETRY_COUNT).toBe(3);
	});
});
