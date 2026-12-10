import { describe, expect, it } from "@jest/globals";
import { NumericRange } from "../../src/numeric-range";

describe("NumericRange", () => {
	it("rejects lo above hi but not lo equal to hi", () => {
		expect(() => new NumericRange(100, 0)).toThrow(RangeError);
		expect(new NumericRange(5, 5)).toMatchObject({ lo: 5, hi: 5 });
	});

	it("clamps to its bounds", () => {
		const range = new NumericRange(0, 100);
		expect([50, -10, 200].map((n) => range.clamp(n))).toEqual([50, 0, 100]);
	});
});
