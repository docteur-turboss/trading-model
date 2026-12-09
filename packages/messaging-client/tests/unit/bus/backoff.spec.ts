import { describe, expect, it } from "@jest/globals";
import {
	DELIVERY_ATTEMPT_TIMEOUT_MS,
	retryDueMs,
} from "../../../src/bus/backoff";

describe("retryDueMs", () => {
	it("should wait 2 s ±20 % after the first attempt's timeout", () => {
		for (let i = 0; i < 50; i++) {
			const backoff = retryDueMs(1) - DELIVERY_ATTEMPT_TIMEOUT_MS;
			expect(backoff).toBeGreaterThanOrEqual(1600);
			expect(backoff).toBeLessThanOrEqual(2400);
		}
	});

	// A replica must not start an attempt while another one may still be in flight.
	it("should wait for the previous attempt to time out, then for the backoff capped at 20s", () => {
		for (let deliveries = 1; deliveries <= 10; deliveries++) {
			const due = retryDueMs(deliveries);
			expect(due).toBeGreaterThanOrEqual(DELIVERY_ATTEMPT_TIMEOUT_MS);
			expect(due).toBeLessThanOrEqual(DELIVERY_ATTEMPT_TIMEOUT_MS + 20_000);
		}
	});
});
