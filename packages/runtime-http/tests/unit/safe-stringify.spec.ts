import { describe, expect, it } from "@jest/globals";
import { safeStringify } from "../../src/safe-stringify";

const shared = { a: 1 };
const circular: Record<string, unknown> = { a: 1 };
circular.self = circular;

describe("safeStringify", () => {
	it.each([
		["normal objects", { a: 1, b: "hello" }, '{"a":1,"b":"hello"}'],
		["BigInt values", { big: BigInt(123) }, '{"big":"123"}'],
		["circular references", circular, '{"a":1,"self":"[Circular]"}'],
		[
			"shared non-circular references",
			{ x: shared, y: shared },
			'{"x":{"a":1},"y":{"a":1}}',
		],
	])("should stringify %s", (_case, value, expected) => {
		expect(safeStringify(value)).toBe(expected);
	});

	it("should use custom replacer", () => {
		const result = safeStringify({ password: "secret" }, 0, (key, val) =>
			key === "password" ? "***" : val
		);
		expect(result).toBe('{"password":"***"}');
	});

	it("should handle pretty printing", () => {
		expect(safeStringify({ a: 1 }, 2)).toContain("\n");
	});
});
