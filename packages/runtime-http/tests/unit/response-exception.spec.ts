import { describe, expect, it } from "@jest/globals";
import { ResponseException } from "@trading-model/runtime-http/response-exception";

describe("ResponseException", () => {
	it.each([
		["unauthorized", "no auth", 401],
		["forbidden", { code: "ERR" }, 403],
	] as const)("%s() keeps the reason %j", (method, reason, status) => {
		expect(ResponseException(reason)[method]()).toEqual({
			status,
			data: reason,
		});
	});
});
