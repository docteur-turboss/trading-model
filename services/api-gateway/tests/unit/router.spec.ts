import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import { createReq } from "../helpers/express";

const ENV: any = {
	RATE_LIMIT_WINDOW_MS: 60000,
	RATE_LIMIT_MAX: 1000,
	CACHE_TTL_MS: 5000,
	ALLOWED_PROXY_CIDRS: "10.0.0.0/8",
};

jest.mock("@trading-model/runtime-http/catch-error", () => ({
	catchSync: (fn: any) => fn,
}));
jest.mock("@trading-model/runtime-http/response-exception", () => ({
	sendResponse: (data: any, status: number) => ({ status, data }),
}));
jest.mock("@trading-model/runtime-http/logger", () =>
	require("../helpers/logger").loggerMock()
);
jest.mock("node:dns/promises", () => require("../helpers/dns").dnsMock());
jest.mock("../../src/adapters/outbound/proxy-handler", () => ({
	forwardRequest: jest.fn<(...args: any[]) => any>(),
}));
jest.mock("../../src/adapters/inbound/auth", () => ({
	createAuthMiddleware: () => (_req: any, _res: any, next: () => void) =>
		next(),
	// Every scope unless the request sets its own.
	authOf: (req: any) => ({
		apiKeyScopes: req.apiKeyScopes ?? ["read", "audit:read"],
	}),
}));

import { lookup as dnsLookup } from "node:dns/promises";
import { createRouter } from "../../src/adapters/inbound/router";
import { forwardRequest } from "../../src/adapters/outbound/proxy-handler";

const lookup = dnsLookup as unknown as jest.Mock<(...args: any[]) => any>;
const forward = jest.mocked(forwardRequest);
const REARM = "/v1/risk-execution/admin/kill-switch/rearm";
const OK = JSON.stringify({ data: "ok" });
const UNAVAILABLE = { status: 503, data: { error: "Service unavailable" } };

function mockForward(body = OK, type = "application/json") {
	forward.mockResolvedValue({
		status: 200 as never,
		body,
		headers: { "content-type": type },
	});
}

describe("router catch-all handler", () => {
	let router: ReturnType<typeof createRouter>;
	let lastRes: { locals: { routeLabel?: string } };

	// Each test expires the addresses it resolved: none reaches the next one.
	beforeEach(() => {
		jest.clearAllMocks();
		jest.useFakeTimers();
		mockForward();
		router = createRouter(ENV);
	});
	afterEach(() => {
		jest.runOnlyPendingTimers();
		jest.useRealTimers();
	});

	/** Express leaves the query string out of `req.path` only. */
	function call(url: string, method = "GET", apiKeyScopes?: string[]) {
		lastRes = { locals: {} };
		const handle = router.stack[router.stack.length - 1].handle as unknown as (
			req: unknown,
			res: unknown
		) => Promise<any>;
		const path = url.split("?")[0];
		return handle(createReq({ method, path, url, apiKeyScopes }), lastRes);
	}

	it.each([
		[
			"/bad-route",
			"Invalid route format. Expected /v{version}/{serviceName}/**",
		],
		["/v0/invalid/path", "Invalid version number"],
	])("answers 400 to %s", async (path, error) => {
		expect(await call(path)).toEqual({ status: 400, data: { error } });
	});

	it("labels the request with its public route pattern, not the raw path", async () => {
		await call("/v1/audit-logger/events/abc-123");
		expect(lastRes.locals.routeLabel).toBe(
			"/v1/audit-logger/events/:messageId"
		);
	});

	it("answers 503 when the service name does not resolve", async () => {
		expect(await call("/v1/trader-trainer/training-status")).toEqual(
			UNAVAILABLE
		);
		expect(forward).not.toHaveBeenCalled();
	});

	it("forwards the query string with the path", async () => {
		await call(
			"/v2/financial-scraper/signals/assets/BTC?from=2026-11-01&to=2026-11-02"
		);

		expect(forward).toHaveBeenCalledWith(
			expect.objectContaining({
				target: { host: "10.0.1.5", port: 3000 },
				path: "/v2/signals/assets/BTC?from=2026-11-01&to=2026-11-02",
			}),
			ENV
		);
	});

	it("does not serve a cached answer to another query of the same path", async () => {
		await call("/v1/audit-logger/events?page=1");
		mockForward("page 2");

		expect(await call("/v1/audit-logger/events?page=2")).toMatchObject({
			data: "page 2",
		});
	});

	it("serves a cached GET again, without a DNS lookup nor a proxy call", async () => {
		const path = "/v1/audit-logger/events/cached-test";
		expect(await call(path)).toEqual({
			status: 200,
			data: OK,
			contentType: "application/json",
		});
		lookup.mockClear();

		expect(await call(path)).toEqual({ status: 200, data: OK });
		expect(lookup).not.toHaveBeenCalled();
		expect(forward).toHaveBeenCalledTimes(1);
	});

	it("reuses a resolved address until its TTL, never a failure", async () => {
		// POST: never answered from the response cache.
		const rearm = () => call(REARM, "POST", ["risk:rearm"]);
		lookup.mockRejectedValueOnce(new Error("getaddrinfo EAI_AGAIN"));

		expect((await rearm()).status).toBe(503);
		await Promise.all([rearm(), rearm()]);
		await rearm();
		expect(lookup).toHaveBeenCalledTimes(2);

		jest.advanceTimersByTime(2000);
		await rearm();
		expect(lookup).toHaveBeenCalledTimes(3);
	});

	it("answers 503 after 2 s of DNS silence, without a second lookup", async () => {
		let answer: (value: unknown) => void = () => {};
		lookup.mockReturnValueOnce(
			new Promise((resolve) => {
				answer = resolve;
			})
		);

		for (let attempt = 0; attempt < 2; attempt++) {
			const result = call("/v1/audit-logger/events/slow-dns");
			await jest.advanceTimersByTimeAsync(2000);
			expect((await result).status).toBe(503);
		}
		expect(lookup).toHaveBeenCalledTimes(1);

		answer({ address: "10.0.1.5", family: 4 }); // frees the shared entry
	});

	// The cause is logged, never returned: it would map the internal network.
	it.each([new Error("connect ECONNREFUSED"), "string error"])(
		"answers 503 on proxy failure %s without the cause",
		async (cause) => {
			forward.mockRejectedValue(cause);

			expect(await call("/v1/audit-logger/events/error-path")).toEqual(
				UNAVAILABLE
			);
		}
	);

	it.each([
		["GET", "/v1/audit-logger/events", [], 403],
		["GET", "/v1/audit-logger/events", ["read"], 403],
		["GET", "/v1/audit-logger/events", ["read", "audit:read"], 200],
		["POST", REARM, ["risk:admin"], 403],
		["POST", REARM, ["risk:rearm"], 200],
		["POST", "/v1/risk-execution/admin/kill-switch", ["risk:rearm"], 403],
	])("%s %s with %j answers %i", async (method, path, scopes, status) => {
		expect((await call(path, method, scopes)).status).toBe(status);
	});

	it("relays a non-JSON response body", async () => {
		mockForward("plain text response", "text/plain");

		expect(await call("/v1/audit-logger/events/plain-text")).toEqual({
			status: 200,
			data: "plain text response",
			contentType: "text/plain",
		});
	});
});
