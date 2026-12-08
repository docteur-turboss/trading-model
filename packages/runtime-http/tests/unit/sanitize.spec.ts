import { describe, expect, it } from "@jest/globals";
import { sanitizeForLog } from "../../src/sanitize";

describe("sanitizeForLog", () => {
	it("handles many BEGIN markers without END in linear time", () => {
		const start = Date.now();
		const input = "-----BEGIN X-----".repeat(20000);
		expect(sanitizeForLog(input)).toBe(input);
		expect(Date.now() - start).toBeLessThan(1000);
	});

	it("should redact PEM content in strings", () => {
		const pemStr =
			"some text\n-----BEGIN CERTIFICATE-----\nZm9v\n-----END CERTIFICATE-----\nmore text";
		expect(sanitizeForLog(pemStr)).toBe("some text\n[REDACTED PEM]\nmore text");
	});

	it("should keep the shape, cause chain and error code of wrapped errors", () => {
		const root = Object.assign(new Error("connect ECONNREFUSED"), {
			code: "ECONNREFUSED",
		});
		const wrapped = Object.assign(new Error("Failed to publish"), {
			cause: root,
		});

		expect(sanitizeForLog(wrapped)).toMatchObject({
			name: "Error",
			message: "Failed to publish",
			stack: expect.any(String),
			cause: { message: "connect ECONNREFUSED", code: "ECONNREFUSED" },
		});
	});

	const noStack = Object.defineProperty(new Error("bad"), "stack", {
		value: undefined,
	});

	it.each([
		["Error", noStack],
		["TypeError", { name: "TypeError", message: "bad" }],
	])("should add no stack to a %s without one", (name, err) => {
		const result = sanitizeForLog(err);
		expect(result).toMatchObject({ name, message: "bad" });
		expect(result).not.toHaveProperty("stack");
	});

	it.each(["hello world", 42, true, null, undefined])(
		"should return %s unchanged",
		(value) => {
			expect(sanitizeForLog(value)).toBe(value);
		}
	);
});
