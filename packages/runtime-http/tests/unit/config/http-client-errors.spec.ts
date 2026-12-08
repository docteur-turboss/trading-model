import { describe, expect, it, jest } from "@jest/globals";
import {
	computeRetryDelay,
	createHttpClientError,
	createHttpClientTimeoutError,
	DEFAULT_RETRY_COUNT,
	isRetryableStatus,
} from "@trading-model/runtime-http/http-client-errors";

describe("HttpClientError", () => {
	it.each([undefined, 404])("carries message and status code %s", (status) => {
		expect(createHttpClientError("boom", status as never)).toMatchObject({
			message: "boom",
			code: "HttpClientError",
			name: "HttpClientError",
			statusCode: status,
		});
	});

	it("creates a timeout error with message and timeoutMs", () => {
		expect(createHttpClientTimeoutError("timed out", 5000)).toMatchObject({
			message: "timed out",
			timeoutMs: 5000,
			code: "HttpClientTimeoutError",
			name: "HttpClientTimeoutError",
		});
	});
});

describe("retry policy", () => {
	it.each([500, 502, 503])("retries a %i", (status) => {
		expect(isRetryableStatus(status)).toBe(true);
	});

	it.each([429, 400, 403, 404, 200])("does not retry a %i", (status) => {
		expect(isRetryableStatus(status)).toBe(false);
	});

	it("adds jitter by default", () => {
		const random = jest.spyOn(Math, "random").mockReturnValue(0.5);
		expect(computeRetryDelay(1)).toBe(400);
		random.mockRestore();
	});

	it("retries 3 times by default", () => {
		expect(DEFAULT_RETRY_COUNT).toBe(3);
	});
});
