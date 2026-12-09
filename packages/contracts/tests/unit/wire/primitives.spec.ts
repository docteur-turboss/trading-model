import { describe, expect, it } from "@jest/globals";
import { isObject } from "../../../src/wire/primitives";

describe("isObject", () => {
	it.each([
		[{ key: "value" }, true],
		[null, false],
		[[], false],
		[42, false],
	])("returns %p for %p", (input, expected) => {
		expect(isObject(input)).toBe(expected);
	});
});
