import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { createReq, createRes } from "../helpers/express";

jest.mock("@trading-model/runtime-http/catch-error", () => ({
	catchSync: (fn: any) => fn,
}));
jest.mock("@trading-model/runtime-http/response-exception", () => ({
	sendResponse: (data: any, status: number) => ({ status, data }),
}));

import { createAuthMiddleware } from "../../src/adapters/inbound/auth";

const ENV: any = { AUTH_TOKEN_HEADER: "x-api-key" };
const MIDDLEWARE = createAuthMiddleware(ENV);

const authenticate = async (
	headers: Record<string, string>,
	req: any = createReq(),
	res: any = createRes()
): Promise<unknown> =>
	MIDDLEWARE(Object.assign(req, { headers }), res, () => undefined);

describe("AUTH_MIDDLEWARE", () => {
	beforeEach(() => {
		ENV.AUTH_TOKENS = "a:read:valid-token-1,b:read:valid-token-2";
	});

	it.each<[Record<string, string>]>([
		[{ "x-api-key": "valid-token-1" }],
		[{ authorization: "valid-token-2" }],
		[{ authorization: "Bearer valid-token-1" }],
		[{ authorization: "bearer valid-token-1" }],
	])("accepts %j", async (headers) => {
		expect(await authenticate(headers)).toBeUndefined();
	});

	it.each<[Record<string, string>, string]>([
		[{}, "Missing authentication token"],
		[{ "x-api-key": "invalid" }, "Invalid authentication token"],
		[{ authorization: "Bearer nope" }, "Invalid authentication token"],
	])("rejects %j with 401", async (headers, error) => {
		expect(await authenticate(headers)).toMatchObject({
			status: 401,
			data: { error },
		});
	});

	it("sets the key name and scopes of a named key", async () => {
		ENV.AUTH_TOKENS = "ops-alice:read:alice-secret";
		const req: any = createReq();
		const res = { setHeader: jest.fn() };

		await authenticate({ "x-api-key": "alice-secret" }, req, res);

		expect(req.apiKeyName).toBe("ops-alice");
		expect(req.apiKeyScopes).toEqual(["read"]);
		expect(res.setHeader).toHaveBeenCalledWith("x-actor", "ops-alice");
	});

	it("ignores a bare-secret entry: its secret authenticates nobody", async () => {
		ENV.AUTH_TOKENS = "bare-secret,ops:read:ok-secret";

		expect(await authenticate({ "x-api-key": "bare-secret" })).toMatchObject({
			status: 401,
		});
	});

	it("gives distinct identities to tokens sharing an 8-char prefix", async () => {
		ENV.AUTH_TOKENS = "a:read:abcdefgh-1,b:read:abcdefgh-2";
		const first: any = createReq();
		const second: any = createReq();

		await authenticate({ "x-api-key": "abcdefgh-1" }, first);
		await authenticate({ "x-api-key": "abcdefgh-2" }, second);

		expect(first.clientIdentity).not.toEqual(second.clientIdentity);
		expect(first.clientIdentity).not.toContain("abcdefgh");
	});

	it("answers 503 when AUTH_TOKENS is empty", async () => {
		ENV.AUTH_TOKENS = "";

		expect(await authenticate({ "x-api-key": "any-token" })).toMatchObject({
			status: 503,
			data: { error: "Server misconfiguration: no valid tokens configured" },
		});
	});
});
