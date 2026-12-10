import http from "node:http";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import { HTTP_HEADERS } from "@trading-model/contracts/http-headers";
import express from "express";

jest.setTimeout(15000);

const ENV: any = {
	NODE_ENV: "test",
	RATE_LIMIT_WINDOW_MS: 60000,
	RATE_LIMIT_MAX: 1000,
	CACHE_TTL_MS: 30000,
	AUTH_TOKEN_HEADER: "x-api-key",
	AUTH_TOKENS:
		"all:read+audit:read:test-token,b:read+audit:read:other-token,ops-alice:read+audit:read:alice-secret",
	PROXY_TIMEOUT_MS: 5000,
	ALLOWED_PROXY_CIDRS: "10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,127.0.0.0/8",
};

jest.mock("@trading-model/runtime-http/logger", () =>
	require("../helpers/logger").loggerMock()
);
jest.mock("node:dns/promises", () => require("../helpers/dns").dnsMock());
jest.mock("../../src/adapters/outbound/proxy-handler", () => ({
	forwardRequest: jest.fn<(...args: any[]) => any>(),
}));

import { createRouter } from "../../src/adapters/inbound/router";
import { forwardRequest } from "../../src/adapters/outbound/proxy-handler";
import { safeHeaders } from "../../src/shared/proxy-header-sanitizer";

const EVENTS = "/v1/audit-logger/events";

let server: http.Server;

async function listen(env = ENV): Promise<void> {
	const app = express();
	app.use(express.json());
	app.use("/", createRouter(env));
	await new Promise<void>((resolve) => {
		server = app.listen(0, () => resolve());
	});
}

async function request(
	path: string,
	headers: Record<string, string> = {
		[HTTP_HEADERS.X_API_KEY]: "test-token",
	},
	method = "GET",
	body?: unknown
): Promise<{ status: number; body: unknown }> {
	const { port } = server.address() as { port: number };
	const data = body ? JSON.stringify(body) : "";
	return new Promise((resolve, reject) => {
		const options = {
			hostname: "localhost",
			port,
			path,
			method,
			headers: {
				"Content-Type": "application/json",
				"Content-Length": String(Buffer.byteLength(data)),
				Connection: "close",
				...headers,
			},
		};
		const req = http.request(options, (res) => {
			let raw = "";
			res.on("data", (chunk: Buffer) => {
				raw += chunk.toString();
			});
			res.on("end", () =>
				resolve({ status: res.statusCode as number, body: JSON.parse(raw) })
			);
			res.on("error", reject);
		});
		req.on("error", reject);
		req.end(data);
	});
}

beforeEach(() => {
	jest.clearAllMocks();
	jest.mocked(forwardRequest).mockResolvedValue({
		status: 200 as never,
		body: JSON.stringify({ data: "ok" }),
		headers: { "content-type": "application/json" },
	});
});

afterEach(async () => {
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
});

describe("API Gateway — Routes Integration", () => {
	beforeEach(() => listen());

	it.each([
		["without an auth token", {}, "Missing authentication token"],
		[
			"with an invalid token",
			{ [HTTP_HEADERS.X_API_KEY]: "invalid-token" },
			"Invalid authentication token",
		],
	])("rejects a request %s", async (_case, headers, error) => {
		expect(await request(EVENTS, headers)).toEqual({
			status: 401,
			body: { error },
		});
	});

	it("proxies a request with a valid token to the service path", async () => {
		expect(await request(`${EVENTS}/stats`)).toEqual({
			status: 200,
			body: { data: "ok" },
		});
		expect(forwardRequest).toHaveBeenCalledTimes(1);
		expect(jest.mocked(forwardRequest).mock.calls[0][0]).toMatchObject({
			path: "/v1/events/stats",
		});
	});

	it("forwards a request with the key name as x-actor, never the secret nor a client x-actor", async () => {
		const result = await request(`${EVENTS}/actor-check`, {
			[HTTP_HEADERS.X_API_KEY]: "alice-secret",
			"x-actor": "forged",
		});
		expect(result.status).toBe(200);
		const { req } = jest.mocked(forwardRequest).mock.calls[0][0];
		const forwarded = safeHeaders(req, "x-api-key");
		expect(forwarded["x-actor"]).toBe("ops-alice");
		expect(JSON.stringify(forwarded)).not.toContain("alice-secret");
	});

	it.each([
		["GET", "/v2/audit-logger/events"],
		["GET", "/v1/audit-logger"],
		["POST", "/v1/discovery-server/register"],
		["POST", "/v1/discovery-server/heartbeat"],
		["POST", "/v1/discovery-server/unregister"],
		["POST", "/v1/dlq-service/dlq/replay"],
		["GET", "/v1/financial-scraper/candles/symbols/BTCUSDT"],
		["GET", "/v1/financial-scraper/metrics"],
		["GET", "/v1/nonexistent-service/ping"],
		// URL normalization would forward these to POST /register.
		["POST", "/v1/discovery-server/services/../register"],
		["POST", "/v1/discovery-server/services/%2e%2e/register"],
		["POST", "/v1/discovery-server/services\\..\\register"],
	])(
		"should not proxy %s %s, which is not a public route",
		async (method, path) => {
			const result = await request(path, undefined, method, {
				serviceName: "api-gateway",
				ip: "10.0.0.9",
				port: 22,
			});
			expect(result).toEqual({
				status: 404,
				body: { error: "Route not found" },
			});
			expect(forwardRequest).not.toHaveBeenCalled();
		}
	);
});

describe("API Gateway — Rate Limiting Integration", () => {
	beforeEach(() => listen({ ...ENV, RATE_LIMIT_MAX: 2 }));

	const status = async (key = "test-token", forwardedFor = "203.0.113.0") =>
		(
			await request(EVENTS, {
				[HTTP_HEADERS.X_API_KEY]: key,
				"X-Forwarded-For": forwardedFor,
			})
		).status;

	it("counts each API client separately (all share the edge proxy address)", async () => {
		expect(await status()).toBe(200);
		expect(await status()).toBe(200);
		expect(await request(EVENTS)).toMatchObject({
			status: 429,
			body: { error: "Too many requests" },
		});
		expect(await status("other-token")).toBe(200);
	});

	it("answers 429 to invalid keys over the limit without blocking a valid client", async () => {
		expect(await status("bad")).toBe(401);
		expect(await status("bad")).toBe(401);
		expect(await status("bad")).toBe(429);
		// Same /24 as the flood, then another one.
		expect(await status()).toBe(200);
		expect(await status("bad")).toBe(429);
		expect(await status("bad", "198.51.100.0")).toBe(401);
	});
});
