import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import { DurationMs } from "@trading-model/primitives/primitives";

import { CircuitBreaker } from "../../src/circuit-breaker";

beforeEach(() => {
	jest.useFakeTimers();
});

afterEach(() => {
	jest.useRealTimers();
});

describe("CircuitBreaker", () => {
	const breaker = (failureThreshold: number) =>
		new CircuitBreaker({
			failureThreshold,
			cooldownMs: DurationMs.of(60_000),
		});

	it("opens at the failure threshold, then closes on recordSuccess", () => {
		const cb = breaker(3);
		for (let i = 0; i < 3; i++) {
			expect(cb.check("svc-a")).toBe("closed");
			cb.recordFailure("svc-a");
		}
		expect(cb.check("svc-a")).toBe("open");

		cb.recordSuccess("svc-a");
		expect(cb.check("svc-a")).toBe("closed");
	});

	it("uses default config when no options provided", () => {
		const cb = new CircuitBreaker();
		for (let i = 0; i < 5; i++) {
			cb.recordFailure("svc");
		}
		expect(cb.check("svc")).toBe("open");
	});

	it("tracks keys independently, one reused machine per key", () => {
		const cb = breaker(1);
		cb.recordFailure("svc-a");
		expect(cb.check("svc-a")).toBe("open");
		expect(cb.check("svc-b")).toBe("closed");
		expect(cb.getMachine("svc-a")).toBe(cb.getMachine("svc-a"));
		expect(cb.getMachine("svc-b")).not.toBe(cb.getMachine("svc-a"));
	});

	it("transitions to half-open after cooldown", () => {
		const cb = breaker(1);
		cb.recordFailure("svc-a");
		expect(cb.check("svc-a")).toBe("open");

		jest.advanceTimersByTime(60_001);
		expect(cb.check("svc-a")).toBe("half-open");
	});
});
