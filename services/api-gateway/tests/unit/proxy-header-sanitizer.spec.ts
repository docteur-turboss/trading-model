import { describe, expect, it } from "@jest/globals";
import { safeHeaders } from "../../src/shared/proxy-header-sanitizer";
import { createReq } from "../helpers/express";

/** The headers forwarded for a request built from `req`. */
const sent = (req: Record<string, unknown>, tokenHeader = "x-api-key") =>
	safeHeaders(createReq(req), tokenHeader);

describe("safeHeaders", () => {
	it("joins array values and drops values that are not strings", () => {
		const headers = sent({
			headers: { accept: ["text/html", "text/plain"], "content-length": 42 },
		});

		expect(headers.accept).toBe("text/html, text/plain");
		expect(headers["content-length"]).toBeUndefined();
	});

	it.each([
		[
			"the /24 given by the edge proxy",
			{ ip: "203.0.113.57", headers: { "x-forwarded-for": "192.0.2.0" } },
			"192.0.2.0",
		],
		["the anonymized caller address", { ip: "203.0.113.57" }, "203.0.113.0"],
		[
			"the socket address without req.ip",
			{ ip: undefined, socket: { remoteAddress: "10.0.0.1" } },
			"10.0.0.0",
		],
		["unknown without any address", { ip: undefined, socket: {} }, "unknown"],
	])("sends as x-forwarded-for %s", (_case, req, forwardedFor) => {
		expect(sent(req)["x-forwarded-for"]).toBe(forwardedFor);
	});

	it("drops credentials, hop-by-hop headers and x-real-ip", () => {
		const headers = sent({
			headers: {
				authorization: "Bearer t",
				"x-api-key": "k",
				host: "gateway",
				connection: "keep-alive",
				"x-real-ip": "198.51.100.23",
				accept: "application/json",
			},
		});

		expect(Object.keys(headers)).toEqual(
			expect.not.arrayContaining([
				"authorization",
				"x-api-key",
				"host",
				"x-real-ip",
			])
		);
		expect(headers.accept).toBe("application/json");
	});

	it("drops a client x-actor when the request has no key name", () => {
		const headers = sent({
			apiKeyName: null,
			headers: { "x-actor": "forged" },
		});

		expect(headers["x-actor"]).toBeUndefined();
	});

	it.each([
		[
			"a valid id",
			"9f1c2d3e-4a5b-4c6d-8e7f-0123456789ab",
			"9f1c2d3e-4a5b-4c6d-8e7f-0123456789ab",
		],
		["too long", "a".repeat(129), /^[0-9a-f-]{36}$/],
		["with spaces or control chars", "abc\r\ninjected", /^[0-9a-f-]{36}$/],
		["a repeated header", ["a", "b"], /^[0-9a-f-]{36}$/],
	])("request id: %s", (_name, value, expected) => {
		expect(
			sent({ headers: { "x-request-id": value } })["x-request-id"]
		).toMatch(expected);
	});

	it("drops the configured AUTH_TOKEN_HEADER, whatever its name", () => {
		const headers = sent(
			{ headers: { "x-gateway-key": "secret", accept: "a" } },
			"X-Gateway-Key"
		);

		expect(headers["x-gateway-key"]).toBeUndefined();
		expect(headers.accept).toBe("a");
	});
});
