import { describe, expect, it } from "@jest/globals";
import { parseCommaSeparated } from "../../src/comma-separated";

describe("parseCommaSeparated", () => {
	it.each([
		[" a ,b , c ", ["a", "b", "c"]],
		["a,,   ,b,", ["a", "b"]],
		["", []],
		["solo", ["solo"]],
	])("splits %p", (value, parts) => {
		expect(parseCommaSeparated(value)).toEqual(parts);
	});
});
