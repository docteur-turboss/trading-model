import type { ResolvedEndpoint } from "@trading-model/contracts/wire/service-resolver.types";
import type { Request } from "express";
import {
	proxyAndCache,
	tryServeFromCache,
} from "../../src/application/proxy-dispatcher";
import {
	type ProxyDeps,
	ProxyOverloadedError,
	UpstreamResponseTooLargeError,
	UpstreamTimeoutError,
} from "../../src/domain/ports/gateway.port";

const CTX = {
	serviceName: "svc" as never,
	majorVersion: 1,
	cacheKey: "GET:/x",
	path: "/x",
};
const TARGET = { host: "h", port: 1 } as unknown as ResolvedEndpoint;

function deps() {
	return {
		forward: jest.fn().mockResolvedValue({
			status: 200,
			body: '{"a":1}',
			headers: { "content-type": "application/json; charset=utf-8" },
		}),
		cache: { get: jest.fn(), set: jest.fn() },
		observeDuration: jest.fn(),
	} satisfies ProxyDeps;
}

const run = (d: ProxyDeps, method = "GET") =>
	proxyAndCache({ method, headers: {} } as Request, TARGET, CTX, d);

describe("proxyAndCache", () => {
	it("forwards and caches a GET 200", async () => {
		const d = deps();
		const res = await run(d);
		expect(res.status).toBe(200);
		expect(res.data).toBe('{"a":1}');
		expect(res.contentType).toBe("application/json; charset=utf-8");
		expect(d.cache.set).toHaveBeenCalledWith("GET:/x", {
			data: '{"a":1}',
			status: 200,
			chars: 7,
		});
		expect(d.observeDuration).toHaveBeenCalledTimes(1);
		expect(d.observeDuration).toHaveBeenCalledWith(
			{ service: "svc", status: "200" },
			expect.any(Number)
		);
	});

	it("relays only Retry-After and Cache-Control, without caching", async () => {
		const d = deps();
		const relayed = { "retry-after": "5", "cache-control": "no-store" };
		d.forward.mockResolvedValue({
			status: 200,
			body: "{}",
			headers: {
				...relayed,
				"content-type": "application/json",
				"set-cookie": "a=1",
			},
		});
		const res = await run(d);
		expect(res.headers).toEqual(relayed);
		expect(d.cache.set).not.toHaveBeenCalled();
	});

	it("does not cache a POST", async () => {
		const d = deps();
		await run(d, "POST");
		expect(d.cache.set).not.toHaveBeenCalled();
	});

	it.each([
		[new Error("boom"), 503, "Service unavailable", undefined],
		[new UpstreamTimeoutError(10), 504, "Upstream timeout", undefined],
		[
			new ProxyOverloadedError(1),
			503,
			"Gateway overloaded",
			{ "Retry-After": "1" },
		],
		[
			new UpstreamResponseTooLargeError(8),
			502,
			"Upstream response too large",
			undefined,
		],
	])("answers and observes %s as %i", async (err, status, error, headers) => {
		const d = deps();
		d.forward.mockRejectedValue(err);
		const res = await run(d);
		expect(res.status).toBe(status);
		expect(res.data).toEqual({ error });
		expect(res.headers).toEqual(headers);
		expect(d.cache.set).not.toHaveBeenCalled();
		expect(d.observeDuration).toHaveBeenCalledWith(
			{ service: "svc", status: String(status) },
			expect.any(Number)
		);
	});
});

describe("tryServeFromCache", () => {
	it("serves a hit and skips non-GET", () => {
		const cache = {
			get: jest.fn().mockReturnValue({ data: { a: 1 }, status: 200 }),
			set: jest.fn(),
		};
		const count = jest.fn();
		expect(tryServeFromCache("GET", "k", cache, count)?.status).toBe(200);
		expect(tryServeFromCache("POST", "k", cache, count)).toBeNull();
		cache.get.mockReturnValue(undefined);
		expect(tryServeFromCache("GET", "k", cache, count)).toBeNull();
		expect(count.mock.calls).toEqual([["hit"], ["miss"]]);
	});
});
