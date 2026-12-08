import { describe, expect, it } from "@jest/globals";
import { HTTP_STATUS } from "@trading-model/contracts/http-status";
import {
	ResponseException,
	sendResponse,
} from "@trading-model/runtime-http/response-exception";

describe("ResponseException", () => {
	it.each([
		["unauthorized", "no auth", 401],
		["forbidden", "forbidden", 403],
		["forbidden", { code: "ERR" }, 403],
		["forbidden", null, 403],
	] as const)("%s() keeps the reason %j", (method, reason, status) => {
		expect(ResponseException(reason)[method]()).toEqual({
			status,
			data: reason,
		});
	});

	it("defaults to an empty reason", () => {
		expect(ResponseException().unauthorized().data).toBe("");
	});

	it.each([
		[{ id: 1 }, HTTP_STATUS.CREATED],
		[null, HTTP_STATUS.NO_CONTENT],
	])("sendResponse returns data %j with its status", (data, status) => {
		expect(sendResponse(data, status)).toEqual({ status, data });
	});
});
