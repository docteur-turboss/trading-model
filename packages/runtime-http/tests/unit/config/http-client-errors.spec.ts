import { describe, expect, it } from "@jest/globals";
import { isRetryableStatus } from "@trading-model/runtime-http/http-client-errors";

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
