import { describe, expect, it } from "@jest/globals";
import { computeExponentialBackoffWithJitter } from "../../src/backoff-config";
import { DurationMs as Ms } from "../../src/primitives/numbers";

const range = { baseDelayMs: Ms.of(100), maxDelayMs: Ms.of(500) };

describe("computeExponentialBackoffWithJitter", () => {
	it("jitters by default within +-20 % and never above maxDelayMs", () => {
		const delays = new Set<number>();
		for (let i = 0; i < 50; i++) {
			const delay = computeExponentialBackoffWithJitter(1, range);
			expect(delay).toBeGreaterThanOrEqual(160);
			expect(delay).toBeLessThan(240);
			delays.add(delay);
			expect(
				computeExponentialBackoffWithJitter(10, range)
			).toBeLessThanOrEqual(500);
		}
		expect(delays.size).toBeGreaterThan(1);
	});
});
