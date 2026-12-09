import { describe, expect, it } from "@jest/globals";
import { sanitizePayload } from "../../../src/bus/payload-sanitizer";

describe("sanitizePayload", () => {
	it.each([42, "hello", true, null, [1, [2, 3], { a: { b: 1 } }]])(
		"should return %j unchanged",
		(value) => {
			expect(sanitizePayload(value)).toEqual(value);
		}
	);

	it("should throw on MongoDB operator keys", () => {
		expect(() => sanitizePayload({ $where: "malicious" })).toThrow(
			"Blocked operator"
		);
		expect(() => sanitizePayload({ $regex: ".*" })).toThrow("Blocked operator");
		expect(() => sanitizePayload({ nested: { $ne: 1 } })).toThrow(
			"Blocked operator"
		);
	});

	it("should not block keys starting with $ that are not MongoDB operators", () => {
		const input = { $custom: "value", $$ref: "data" };
		expect(sanitizePayload(input)).toEqual(input);
	});

	const nested = (depth: number): object =>
		depth === 0 ? {} : { nested: nested(depth - 1) };

	it("should throw only past the maximum nesting depth", () => {
		expect(() => sanitizePayload(nested(9))).not.toThrow();
		expect(() => sanitizePayload(nested(11))).toThrow(
			"Payload exceeds maximum nesting depth"
		);
	});
});
