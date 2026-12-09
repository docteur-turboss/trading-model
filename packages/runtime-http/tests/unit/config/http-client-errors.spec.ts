import { describe, expect, it } from "@jest/globals";
import {
	createHttpClientError,
	createHttpClientTimeoutError,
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
	it.each([
		[500, true],
		[503, true],
		[429, false],
		[404, false],
		[200, false],
	])("retries a %i: %s", (status, retried) => {
		expect(isRetryableStatus(status)).toBe(retried);
	});
});
