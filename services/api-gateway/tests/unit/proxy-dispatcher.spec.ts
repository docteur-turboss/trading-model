import type { Request } from "express";
import { proxy } from "../../src/application/proxy-dispatcher";
import {
	type ProxyDeps,
	ProxyOverloadedError,
	UpstreamResponseTooLargeError,
	UpstreamTimeoutError,
} from "../../src/domain/ports/gateway.port";

const CTX = {
	serviceName: "svc" as never,
	majorVersion: 1,
	path: "/x",
};

function deps() {
	return {
		forward: jest.fn().mockResolvedValue({
			status: 200,
			body: '{"a":1}',
			headers: { "content-type": "application/json; charset=utf-8" },
		}),
		observeDuration: jest.fn(),
	} satisfies ProxyDeps;
}

const run = (d: ProxyDeps) =>
	proxy({ method: "GET", headers: {} } as Request, CTX, d);

describe("proxy", () => {
	it("forwards and relays the answer", async () => {
		const d = deps();
		const res = await run(d);
		expect(res.status).toBe(200);
		expect(res.data).toBe('{"a":1}');
		expect(res.contentType).toBe("application/json; charset=utf-8");
		expect(d.observeDuration).toHaveBeenCalledTimes(1);
		expect(d.observeDuration).toHaveBeenCalledWith(
			{ service: "svc", status: "200" },
			expect.any(Number)
		);
	});

	it("relays only Retry-After and Cache-Control", async () => {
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
		expect(d.observeDuration).toHaveBeenCalledWith(
			{ service: "svc", status: String(status) },
			expect.any(Number)
		);
	});
});
