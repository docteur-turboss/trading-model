import { describe, expect, it } from "@jest/globals";
import {
	DELIVERY_ATTEMPT_TIMEOUT_MS,
	retryDueMs,
} from "../../../src/bus/backoff";

describe("retryDueMs", () => {
	// A replica must not start an attempt while another one may still be in flight.
	it("should wait for the previous attempt to time out, then for the backoff: 2 s ±20 % doubled, capped at 20 s", () => {
		const first = retryDueMs(1) - DELIVERY_ATTEMPT_TIMEOUT_MS;
		expect(first).toBeGreaterThanOrEqual(1600);
		expect(first).toBeLessThanOrEqual(2400);
		for (let deliveries = 1; deliveries <= 10; deliveries++) {
			const due = retryDueMs(deliveries);
			expect(due).toBeGreaterThanOrEqual(DELIVERY_ATTEMPT_TIMEOUT_MS);
			expect(due).toBeLessThanOrEqual(DELIVERY_ATTEMPT_TIMEOUT_MS + 20_000);
		}
	});
});
