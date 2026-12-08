import { describe, expect, it } from "@jest/globals";
import { DateRange } from "../../src/date-range";

const start = new Date("2024-01-01");
const end = new Date("2024-12-31");

describe("DateRange", () => {
	it("keeps its bounds, either one optional", () => {
		expect(new DateRange(start, end)).toMatchObject({ start, end });
		expect(new DateRange(undefined, end).start).toBeUndefined();
		expect(new DateRange(start).end).toBeUndefined();
	});

	it("rejects a start after the end", () => {
		expect(() => new DateRange(end, start)).toThrow(RangeError);
	});

	it("reads query parameters", () => {
		expect(DateRange.fromQueryParams()).toBeUndefined();
		expect(DateRange.fromQueryParams("2024-01-01")).toEqual(
			new DateRange(start)
		);
		expect(DateRange.fromQueryParams("2024-01-01", "2024-12-31")).toEqual(
			new DateRange(start, end)
		);
	});
});
