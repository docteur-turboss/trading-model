import { describe, expect, it } from "@jest/globals";
import { NumericRange } from "../../src/numeric-range";

describe("NumericRange", () => {
	it("rejects lo above hi but not lo equal to hi", () => {
		expect(() => new NumericRange(100, 0)).toThrow(RangeError);
		expect(new NumericRange(5, 5)).toMatchObject({ lo: 5, hi: 5 });
	});
});
