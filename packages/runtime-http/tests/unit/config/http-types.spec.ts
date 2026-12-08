import { describe, expect, it } from "@jest/globals";
import { HttpMethod } from "../../../src/http-types";

describe("HttpMethod re-export", () => {
	it.each([
		["Get", "GET"],
		["Post", "POST"],
		["Put", "PUT"],
		["Delete", "DELETE"],
	] as const)("should have %s", (key, value) => {
		expect(HttpMethod[key]).toBe(value);
	});
});
