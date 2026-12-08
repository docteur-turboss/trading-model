import { describe, expect, it } from "@jest/globals";
import { DurationMs } from "@trading-model/primitives/primitives";

import { CircuitBreaker } from "../../src/circuit-breaker";

describe("CircuitBreaker", () => {
	const breaker = (failureThreshold: number) =>
		new CircuitBreaker({
			failureThreshold,
			cooldownMs: DurationMs.of(60_000),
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
		cb.recordSuccess("svc-a");
		expect(cb.check("svc-a")).toBe("closed");
	});
});
