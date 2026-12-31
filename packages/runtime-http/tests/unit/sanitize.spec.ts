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

	const FORMS: [string, string, string][] = [
		["URL credentials", "redis://user:hunter2@host:6380/0", "hunter2"],
		["Bearer", "Authorization: Bearer abc.DEF-123_xyz", "abc.DEF"],
		["Basic", "got Basic dXNlcjpwYXNz here", "dXNlcjpwYXNz"],
		["JWT", "jwt eyJhbGciOi.eyJzdWIiOiIx.c2ln end", "eyJzdWIi"],
		["key=value", "login password=hunter2 failed", "hunter2"],
		["key: value", "api_key: hunter2, retry", "hunter2"],
		["URL parameter", "GET /x?a=1&access_token=hunter2&b=2", "hunter2"],
		["GitHub", "token ghp_abcdefghijklmnopqrstuvwxyz0123", "ghp_abcdef"],
		["value with colon", "token=abc:def", "abc:def"],
		["value with colon pair", "password=user:pass", "user:pass"],
		["value with equals", "password=a=b", "a=b"],
		["age key", "AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQ", "QQQQQQQQQQ"],
	];

	it.each(FORMS)(
		"masks %s in a message, a stack and a cause",
		(_n, text, secret) => {
			const err = Object.assign(new Error(text), { cause: new Error(text) });
			const out = JSON.stringify(sanitizeForLog(err));
			expect(out).not.toContain(secret);
			expect(JSON.stringify(sanitizeForLog(text))).not.toContain(secret);
		}
	);

	it.each([
		"correlationId=3f2a9c1e-77aa cacheKey=md:abc idempotencyKey: x1",
		"model sha256=9f86d081884c7d659a2feaa0c55ad015 redis://host:6380/0",
	])("keeps useful log text: %s", (text) => {
		expect(sanitizeForLog(text)).toBe(text);
	});

	it("masks secrets in linear time on a long string", () => {
		const start = Date.now();
		sanitizeForLog(
			"a=".repeat(50000) + "x:".repeat(50000) + "a".repeat(200000)
		);
		expect(Date.now() - start).toBeLessThan(1000);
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
