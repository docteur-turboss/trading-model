import { describe, expect, it } from "@jest/globals";
import { safeHeaders } from "../../src/shared/proxy-header-sanitizer";
import { createReq } from "../helpers/express";

describe("safeHeaders", () => {
	it("joins array values and drops values that are not strings", () => {
		const headers = safeHeaders(
			createReq({
				headers: { accept: ["text/html", "text/plain"], "content-length": 42 },
			}),
			"x-api-key"
		);

		expect(headers.accept).toBe("text/html, text/plain");
		expect(headers["content-length"]).toBeUndefined();
	});

	it.each([
		["10.0.0.1", "10.0.0.0"],
		[undefined, "unknown"],
	])("without req.ip, socket address %s gives %s", (remoteAddress, sent) => {
		const req = createReq({ ip: undefined, socket: { remoteAddress } });

		expect(safeHeaders(req, "x-api-key")["x-forwarded-for"]).toBe(sent);
	});

	it("keeps the /24 given by the edge proxy, never x-real-ip", () => {
		const headers = safeHeaders(
			createReq({
				ip: "203.0.113.57",
				headers: {
					"x-real-ip": "198.51.100.23",
					"x-forwarded-for": "192.0.2.0",
				},
			}),
			"x-api-key"
		);

		expect(headers["x-real-ip"]).toBeUndefined();
		expect(headers["x-forwarded-for"]).toBe("192.0.2.0");
	});

	it("falls back to the anonymized caller address", () => {
		const headers = safeHeaders(createReq({ ip: "203.0.113.57" }), "x-api-key");

		expect(headers["x-forwarded-for"]).toBe("203.0.113.0");
	});

	it("drops credentials and hop-by-hop headers", () => {
		const headers = safeHeaders(
			createReq({
				headers: {
					authorization: "Bearer t",
					"x-api-key": "k",
					host: "gateway",
					connection: "keep-alive",
					accept: "application/json",
				},
			}),
			"x-api-key"
		);

		expect(Object.keys(headers)).toEqual(
			expect.not.arrayContaining(["authorization", "x-api-key", "host"])
		);
		expect(headers.accept).toBe("application/json");
	});

	it("drops a client x-actor when the request has no key name", () => {
		const headers = safeHeaders(
			createReq({ apiKeyName: null, headers: { "x-actor": "forged" } }),
			"x-api-key"
		);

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
		const headers = safeHeaders(
			createReq({ headers: { "x-request-id": value as string } }),
			"x-api-key"
		);

		expect(headers["x-request-id"]).toMatch(expected);
	});

	it("drops the configured AUTH_TOKEN_HEADER, whatever its name", () => {
		const headers = safeHeaders(
			createReq({ headers: { "x-gateway-key": "secret", accept: "a" } }),
			"X-Gateway-Key"
		);

		expect(headers["x-gateway-key"]).toBeUndefined();
		expect(headers.accept).toBe("a");
	});
});
