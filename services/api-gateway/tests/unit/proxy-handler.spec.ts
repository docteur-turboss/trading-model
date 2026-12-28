import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { createReq } from "../helpers/express";

const ENV: any = {
	PROXY_TIMEOUT_MS: 10000,
	PROXY_MAX_RESPONSE_BYTES: 16,
	PROXY_MAX_CONCURRENT: 1,
	TLS_KEY_PATH: "/k",
	TLS_CERT_PATH: "/c",
	TLS_CA_PATH: "/a",
};

jest.mock("@trading-model/runtime-http/http-tls-loader", () => ({
	buildHttpsAgentOptions: jest.fn((..._args: any[]) => ({ cert: "cert-pem" })),
}));
jest.mock("@trading-model/runtime-http/logger", () =>
	require("../helpers/logger").loggerMock()
);

/** Replaces `https.request`; `answer` plays the upstream. */
function stubUpstream(
	answer: (res: any, req: any) => void,
	statusCode: number | null = 200
) {
	const res = Object.assign(new EventEmitter(), {
		statusCode,
		headers: { "content-type": "application/json" },
		destroy: jest.fn(),
	});
	const req = Object.assign(new EventEmitter(), {
		write: jest.fn(),
		end: jest.fn(),
		destroy: jest.fn(),
	});
	const sent: any = {};
	require("node:https").request = (opts: any, callback: any) => {
		Object.assign(sent, opts);
		// Once the caller holds the request and has its listeners.
		queueMicrotask(() => {
			callback(res);
			answer(res, req);
		});
		return req;
	};
	return { res, req, sent };
}

const body =
	(...chunks: string[]) =>
	(res: EventEmitter) => {
		for (const chunk of chunks) {
			res.emit("data", Buffer.from(chunk));
		}
		res.emit("end");
	};

function forward(request: Record<string, unknown> = {}) {
	const {
		forwardRequest,
	} = require("../../src/adapters/outbound/proxy-handler");
	const req = createReq({ method: "GET", ...request });
	return forwardRequest(
		{ req, serviceName: "audit-logger", path: "/test" },
		ENV
	);
}

// Required after resetModules: `instanceof` needs the same module instance.
const errors = () => require("../../src/domain/ports/gateway.port");

describe("proxy-handler", () => {
	beforeEach(() => {
		jest.resetModules();
	});

	it("forwards a GET with the gateway SVID, without the API key", async () => {
		const { sent } = stubUpstream(body('{"data":"ok"}'));

		const result = await forward({ headers: { "x-api-key": "secret" } });

		expect(result.status).toBe(200);
		expect(result.body).toBe('{"data":"ok"}');
		expect(sent.headers["x-api-key"]).toBeUndefined();
		expect(sent).toMatchObject({ cert: "cert-pem", rejectUnauthorized: true });
		expect(sent.agent).toMatchObject({ keepAlive: true, maxSockets: 64 });
	});

	it("falls back to 503 when statusCode is null", async () => {
		stubUpstream(body("error"), null);

		expect((await forward()).status).toBe(503);
	});

	// Formatted JSON from the client: 28 bytes, re-serialized as 15.
	it.each([
		["the re-serialized body", { name: "test" }, "15", [['{"name":"test"}']]],
		["no body", {}, undefined, []],
	])(
		"declares the length of %s, not the client's",
		async (_case, payload, length, writes) => {
			const { req, sent } = stubUpstream(body("{}"));

			await forward({
				method: "POST",
				body: payload,
				headers: { "content-length": "28" },
			});

			expect(sent.headers["content-length"]).toBe(length);
			expect(req.write.mock.calls).toEqual(writes);
		}
	);

	it.each([
		["the connection fails", 1],
		["the upstream answer errors mid-body", 0],
	])("rejects when %s", async (_case, source) => {
		stubUpstream((...ends) => ends[source].emit("error", new Error("aborted")));

		await expect(forward()).rejects.toThrow("aborted");
	});

	it("rejects after PROXY_TIMEOUT_MS in total, even if the upstream keeps sending", async () => {
		jest.useFakeTimers();
		try {
			const { res, req } = stubUpstream(() => {});
			const outcome = expect(forward()).rejects.toBeInstanceOf(
				errors().UpstreamTimeoutError
			);
			// One byte every 3 s: the inactivity timeout of the socket never fires.
			for (let i = 0; i < 4; i++) {
				await jest.advanceTimersByTimeAsync(3000);
				res.emit("data", Buffer.from("x"));
			}
			await outcome;
			expect(req.destroy).toHaveBeenCalled();
		} finally {
			jest.useRealTimers();
		}
	});

	it("keeps an upstream answer of exactly PROXY_MAX_RESPONSE_BYTES", async () => {
		stubUpstream(body("[111111111", ",2222]"));

		await expect(forward()).resolves.toMatchObject({ status: 200 });
	});

	it("cuts an upstream answer past PROXY_MAX_RESPONSE_BYTES", async () => {
		const { res } = stubUpstream(body("[111111111", ",222222222"));

		await expect(forward()).rejects.toBeInstanceOf(
			errors().UpstreamResponseTooLargeError
		);
		expect(res.destroy).toHaveBeenCalled();
	});

	it("refuses a request past PROXY_MAX_CONCURRENT", async () => {
		stubUpstream(body("{}"));

		const first = forward();
		await expect(forward()).rejects.toBeInstanceOf(
			errors().ProxyOverloadedError
		);
		await first;
	});

	it("counts the cap per upstream: a full upstream leaves the others served", async () => {
		stubUpstream(body("{}"));
		const {
			forwardRequest,
		} = require("../../src/adapters/outbound/proxy-handler");
		const call = (serviceName: string) =>
			forwardRequest(
				{ req: createReq({ method: "GET" }), serviceName, path: "/t" },
				ENV
			);

		const a = call("a");
		const b = call("b");
		await expect(call("a")).rejects.toBeInstanceOf(
			errors().ProxyOverloadedError
		);
		await Promise.all([a, b]);
	});
});
