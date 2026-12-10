import { describe, expect, it } from "@jest/globals";
import { getLogger, NoopLogger, setLogger } from "../../src/logger-registry";

describe("logger-registry", () => {
	it("returns a no-op logger before any registration", () => {
		for (const level of ["debug", "info", "warn", "error"] as const) {
			expect(() => getLogger()[level]("noop")).not.toThrow();
		}
	});

	it("returns the registered logger after setLogger", () => {
		const fake = { ...NoopLogger };
		setLogger(fake);
		expect(getLogger()).toBe(fake);
	});
});
