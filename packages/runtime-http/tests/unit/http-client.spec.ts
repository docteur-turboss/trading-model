import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import { HTTP_HEADERS } from "@trading-model/contracts/http-headers";
import type { CorrelationId } from "@trading-model/primitives/primitives";
import {
	type DurationMs,
	type FilePath,
	URLString,
} from "@trading-model/primitives/primitives";
import { z } from "zod";
import * as tlsLoader from "../../src/http-tls-loader";
import {
	circuitBreakerRejectionsTotal,
	outboundRequestsTotal,
} from "../../src/outbound-metrics";

jest.mock("https");
jest.mock("fs", () => ({
	promises: {
		access: jest.fn((..._args: any[]) => Promise.resolve()),
		readFile: jest.fn((path: string) => Promise.resolve(`content-of-${path}`)),
	},
	constants: { R_OK: 4 },
	readFileSync: jest.fn(
		(..._args: any[]) => "-----BEGIN CERTIFICATE-----\nmock-content"
	),
	statSync: jest.fn((..._args: any[]) => ({ mtimeMs: 1, ino: 1, size: 1 })),
}));

jest.mock("@opentelemetry/api", () => {
	const actual =
		jest.requireActual<typeof import("@opentelemetry/api")>(
			"@opentelemetry/api"
		);
	return {
		...actual,
		context: {
			...actual.context,
			active: jest.fn((..._args: any[]) => actual.ROOT_CONTEXT),
		},
		propagation: {
			...actual.propagation,
			inject: jest.fn((_ctx: unknown, carrier: Record<string, string>) => {
				carrier.traceparent =
					"00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
			}),
		},
	};
});

import fs from "node:fs";
import https from "node:https";
import { PassThrough } from "node:stream";
import { deflateSync, gzipSync } from "node:zlib";
import type {
	PositiveInt,
	ServiceId,
} from "@trading-model/primitives/primitives";
import { runWithCorrelationId } from "@trading-model/runtime-http/correlation-id";
import { HttpClient } from "@trading-model/runtime-http/http-client";

const requestMock = https.request as jest.Mock<(...args: any[]) => any>;

/** A response that emits `body` in one chunk; no content-type header when `contentType` is omitted. */
function fakeResponse(
	statusCode: number,
	body: string,
	contentType?: string,
	headers: Record<string, string> = {}
) {
	return {
		setEncoding: jest.fn(),
		on: jest.fn((event: string, cb: any) => {
			if (event === "data") {
				cb(body);
			}
			if (event === "end") {
				cb();
			}
		}),
		statusCode,
		headers: contentType
			? { "content-type": contentType, ...headers }
			: headers,
	};
}

function idleRequest() {
	return {
		write: jest.fn<(...args: any[]) => any>(),
		end: jest.fn<(...args: any[]) => any>(),
		on: jest.fn<(...args: any[]) => any>(),
		destroy: jest.fn<(...args: any[]) => any>(),
	};
}

/** Answers every request at once with `respond(callNumber)`; returns the call counter. */
function answerEveryRequest(respond: (call: number) => unknown): () => number {
	let calls = 0;
	requestMock.mockImplementation((_opts: any, cb: any) => {
		calls++;
		cb(respond(calls));
		return idleRequest();
	});
	return () => calls;
}

const API = URLString.of("https://example.com/api");
const url = (host: string) => URLString.of(`https://${host}.example.com/api`);
const TLS = {
	caPath: "/etc/ca.pem" as FilePath,
	certPath: "/etc/cert.pem" as FilePath,
	keyPath: "/etc/key.pem" as FilePath,
};
const OK = { ok: true };
const ONE_RETRY = { retryCount: 1, timeoutMs: 100 as DurationMs };
const readFileSyncMock = fs.readFileSync as jest.Mock<(...args: any[]) => any>;

function streamResponse(headers: Record<string, string>) {
	return Object.assign(new PassThrough(), { statusCode: 200, headers });
}

describe("HttpClient", () => {
	let client: HttpClient;
	let requestCallback: (res: any) => void;
	let mockReq: ReturnType<typeof idleRequest>;
	let errorHandler: (err: Error) => void;
	let lastRequestOptions: any;

	afterEach(() => {
		jest.useRealTimers();
		jest.restoreAllMocks();
		// A mocked request never emits "close": emit it, or its deadline timer keeps the worker alive.
		for (const { value } of requestMock.mock.results) {
			for (const [event, listener] of value?.on.mock.calls ?? []) {
				if (event === "close") {
					listener();
				}
			}
		}
	});

	beforeEach(() => {
		mockReq = idleRequest();
		mockReq.on.mockImplementation((event: string, cb: any) => {
			if (event === "error") {
				errorHandler = cb;
			}
			return mockReq;
		});
		requestMock.mockClear();
		requestMock.mockImplementation((opts: any, cb: any) => {
			requestCallback = cb;
			lastRequestOptions = opts;
			return mockReq;
		});
		client = new HttpClient();
	});

	function simulateResponse(
		statusCode: number,
		body: string,
		contentType?: string
	) {
		requestCallback(fakeResponse(statusCode, body, contentType));
	}

	function respondJson(value: unknown, statusCode = 200) {
		simulateResponse(statusCode, JSON.stringify(value), "application/json");
	}

	async function expectOk(promise: unknown) {
		respondJson(OK);
		await expect(promise).resolves.toEqual(OK);
	}

	/** Sends `count` single-attempt calls that each fail with a socket error. */
	async function failCalls(
		target: URLString,
		count: number,
		options: { serviceName?: ServiceId } = {},
		message = "ECONNRESET"
	) {
		for (let i = 0; i < count; i++) {
			const promise = client.get(target, { retryCount: 0, ...options });
			errorHandler(new Error(message));
			await expect(promise).rejects.toThrow(message);
		}
	}

	it.each([
		["TLS paths", () => new HttpClient(TLS)],
		["no TLS paths", () => new HttpClient({})],
		["createWithTls", () => HttpClient.createWithTls(TLS)],
	])(
		"should read TLS files synchronously, never with fs.promises (%s)",
		(_case, create) => {
			(fs as any).promises.readFile.mockClear();

			expect(create()).toBeInstanceOf(HttpClient);
			expect((fs as any).promises.readFile).not.toHaveBeenCalled();
		}
	);

	it.each([
		["the async context", undefined, "ctx-id"],
		["an explicit header over the context", "explicit-id", "explicit-id"],
	])(
		"should send x-correlation-id from %s, with the W3C traceparent",
		async (_case, explicit, expected) => {
			const headers: Record<string, string> = explicit
				? { [HTTP_HEADERS.CORRELATION_ID]: explicit }
				: {};
			const promise = runWithCorrelationId("ctx-id" as CorrelationId, () =>
				client.get(API, { headers })
			);
			respondJson({});
			await promise;

			expect(lastRequestOptions.headers).toMatchObject({
				[HTTP_HEADERS.CORRELATION_ID]: expected,
				traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
			});
		}
	);

	describe("get", () => {
		it("should send a failing request once with retryCount 0 and count it", async () => {
			const inc = jest.spyOn(outboundRequestsTotal, "inc");

			await failCalls(API, 1, {}, "read ECONNRESET");

			expect(inc).toHaveBeenCalledWith(
				expect.objectContaining({ status: "error" })
			);
			expect(requestMock).toHaveBeenCalledTimes(1);
		});

		it("should reject a non-Error request failure as an Error", async () => {
			const promise = client.get(API, { retryCount: 0 });
			errorHandler("something went wrong" as any);
			await expect(promise).rejects.toThrow("something went wrong");
		});

		it("should reject on timeout", async () => {
			jest.useFakeTimers();
			const promise = client.get(API, {
				timeoutMs: 100 as DurationMs,
				retryCount: 0 as PositiveInt,
			});
			promise.catch(() => undefined);
			await jest.advanceTimersByTimeAsync(150);

			await expect(promise).rejects.toMatchObject({
				name: "HttpClientTimeoutError",
			});
			expect(mockReq.destroy).toHaveBeenCalled();
		});

		it("should reject on JSON parse error", async () => {
			const promise = client.get(API);
			simulateResponse(200, "{invalid json}", "application/json");

			await expect(promise).rejects.toThrow(SyntaxError);
		});

		it("should clear the deadline timer when the request closes", async () => {
			const clearSpy = jest.spyOn(global, "clearTimeout");
			const promise = client.get(API, { timeoutMs: 1000 as DurationMs });
			respondJson(OK);
			const closeCall = mockReq.on.mock.calls.find((c) => c[0] === "close");
			(closeCall![1] as () => void)();
			await promise;
			expect(clearSpy).toHaveBeenCalled();
		});

		it("should throw a generic error when retryCount < 0 (no attempt)", async () => {
			await expect(client.get(API, { retryCount: -1 })).rejects.toThrow(
				"Request failed"
			);
		});
	});

	describe("post", () => {
		it("should send the body and validate the response with the schema", async () => {
			const created = { id: 1, name: "test" };
			const promise = client.post(
				API,
				{ name: "test" },
				undefined,
				z.object({ id: z.number(), name: z.string() })
			);
			respondJson(created, 201);

			await expect(promise).resolves.toEqual(created);
			expect(mockReq.write).toHaveBeenCalledWith('{"name":"test"}');
		});

		it("should send bigint as strings and Sets as arrays, and handle 204", async () => {
			const promise = client.post(API, {
				tradeId: 9007199254740993n,
				bids: new Set([{ price: 1 }]),
			});
			simulateResponse(204, "", "text/plain");

			await expect(promise).resolves.toBeUndefined();
			expect(mockReq.write).toHaveBeenCalledWith(
				'{"tradeId":"9007199254740993","bids":[{"price":1}]}'
			);
		});
	});

	describe("response body and schema", () => {
		const data = z.object({ data: z.string() });
		const json = "application/json";

		it.each([
			["JSON matching the schema", '{"data":"x"}', json, data, { data: "x" }],
			["no content-type, no schema", "raw", undefined, undefined, "raw"],
			["text matching the schema", "raw", undefined, z.literal("raw"), "raw"],
		])("should resolve %s", async (_case, body, type, schema, expected) => {
			const promise = client.get(API, undefined, schema as z.ZodType);
			simulateResponse(200, body, type);

			await expect(promise).resolves.toEqual(expected);
		});

		it.each([
			["JSON", '{"data":123}', json, data],
			["text", "actual", undefined, z.literal("expected")],
		])(
			"should reject %s not matching the schema",
			async (_case, body, type, schema) => {
				const promise = client.get(API, undefined, schema as z.ZodType);
				simulateResponse(200, body, type);

				await expect(promise).rejects.toThrow(z.ZodError);
			}
		);
	});

	describe("TLS", () => {
		it("should throw descriptive error when TLS file cannot be read", () => {
			readFileSyncMock.mockImplementationOnce(() => {
				throw new Error("ENOENT: no such file");
			});

			expect(
				() => new HttpClient({ caPath: "/bad/path.pem" as FilePath })
			).toThrow('Failed to read TLS CA certificate from "/bad/path.pem"');
		});

		it("should not re-read TLS files per request (cached, see http-tls-loader.spec)", async () => {
			const tlsClient = new HttpClient(TLS);
			readFileSyncMock.mockClear();

			await expectOk(tlsClient.get(API));

			expect(fs.readFileSync).not.toHaveBeenCalled();
		});

		it("should pass the rotated SVID to the next request", async () => {
			const tlsClient = new HttpClient(TLS);
			const load = jest.spyOn(tlsLoader, "loadTlsPemBundleSync");
			for (const n of [1, 2]) {
				const pem = { certPem: `cert-${n}`, keyPem: `key-${n}` };
				load.mockReturnValueOnce(pem as never);
				const promise = tlsClient.get(API);
				expect(lastRequestOptions).toMatchObject({
					cert: pem.certPem,
					key: pem.keyPem,
				});
				simulateResponse(204, "", "application/json");
				await promise;
			}
		});
	});

	describe("circuit breaker", () => {
		beforeEach(() => {
			jest.useFakeTimers();
		});

		it("should reject with circuit open after 5 consecutive failures", async () => {
			const target = url("cb-sequential");
			await failCalls(target, 5);

			const promise = client.get(target, { retryCount: 0 });
			await expect(promise).rejects.toMatchObject({ name: "HttpClientError" });
			await expect(promise).rejects.toThrow(
				"Circuit breaker open for cb-sequential.example.com"
			);
			const { values } = await circuitBreakerRejectionsTotal.get();
			expect(values).toContainEqual(
				expect.objectContaining({
					labels: { target: "cb-sequential.example.com", kind: "hostname" },
					value: 1,
				})
			);
		});

		it.each([429, 404])(
			"should not open the circuit on %i responses",
			async (statusCode) => {
				const target = url(`cb-${statusCode}`);
				for (let i = 0; i < 6; i++) {
					const promise = client.get(target, { retryCount: 0 });
					respondJson({}, statusCode);
					await expect(promise).rejects.toMatchObject({
						name: "HttpClientError",
						statusCode,
					});
				}
				await expectOk(client.get(target));
			}
		);

		it("should open the circuit on socket errors outside the retry list", async () => {
			const target = url("cb-unreach");
			await failCalls(target, 5, {}, "EHOSTUNREACH");
			await expect(client.get(target, { retryCount: 0 })).rejects.toThrow(
				"Circuit breaker open"
			);
		});

		it("should reopen the circuit on a half-open failure", async () => {
			const target = url("cb-reopen");
			await failCalls(target, 5);
			jest.advanceTimersByTime(30_001);
			await failCalls(target, 1);

			requestMock.mockClear();
			await expect(client.get(target, { retryCount: 0 })).rejects.toThrow(
				"Circuit breaker open for cb-reopen.example.com"
			);
			expect(https.request).not.toHaveBeenCalled();
		});

		it.each([
			["hostname", undefined],
			["service", "audit-logger" as unknown as ServiceId],
		])(
			"should reset the %s circuit on success after cooldown",
			async (kind, serviceName) => {
				const target = url(`cb-reset-${kind}`);
				await failCalls(target, 5, { serviceName });
				jest.advanceTimersByTime(30_001);

				await expectOk(client.get(target, { retryCount: 0, serviceName }));
			}
		);

		it("should key a named service's circuit by service, whatever the host", async () => {
			const serviceName = "financial-scraper" as unknown as ServiceId;
			await failCalls(url("cb-svc-open-host"), 5, { serviceName });

			await expect(
				client.get(url("different-host-for-svc"), {
					retryCount: 0,
					serviceName,
				})
			).rejects.toThrow("Circuit breaker open for service financial-scraper");
		});
	});

	describe("retry", () => {
		const failure = (status = 503, headers?: Record<string, string>) =>
			fakeResponse(status, "", "text/plain", headers);

		it("should retry on 503 status and eventually succeed", async () => {
			const calls = answerEveryRequest((call) =>
				call <= 2
					? failure()
					: fakeResponse(200, JSON.stringify(OK), "application/json")
			);

			await expect(client.get(API)).resolves.toEqual(OK);
			expect(calls()).toBe(3);
		});

		it("should exhaust retries and throw the last error", async () => {
			answerEveryRequest(() => failure());

			await expect(
				client.get(API, { retryCount: 1 as PositiveInt })
			).rejects.toMatchObject({ name: "HttpClientError" });
		});

		it("should not retry an aborted request", async () => {
			const abort = new AbortController();
			const promise = client.get(API, { signal: abort.signal });
			abort.abort();
			errorHandler(new Error("ECONNRESET"));
			await expect(promise).rejects.toThrow("ECONNRESET");
			expect(requestMock).toHaveBeenCalledTimes(1);
		});

		it("should open the circuit after 5 failed attempts, not 5 calls x 4 attempts", async () => {
			const calls = answerEveryRequest(() =>
				failure(503, { "retry-after": "30" })
			);
			for (let i = 0; i < 10; i++) {
				await client.get(url("budget")).catch(() => undefined);
			}
			expect(calls()).toBe(5);
		});

		it("should not retry a 429", async () => {
			const calls = answerEveryRequest(() =>
				failure(429, { "retry-after": "30" })
			);
			await expect(client.get(url("throttled"))).rejects.toMatchObject({
				statusCode: 429,
			});
			expect(calls()).toBe(1);
		});

		it.each([
			["GET", () => client.get(API, ONE_RETRY)],
			[
				"POST marked idempotent",
				() => client.post(API, {}, { ...ONE_RETRY, idempotent: true }),
			],
		])("should re-send a timed-out %s", async (_case, send) => {
			jest.useFakeTimers();
			const promise = send();
			await jest.advanceTimersToNextTimerAsync();
			await jest.advanceTimersToNextTimerAsync();
			await expectOk(promise);
			expect(https.request).toHaveBeenCalledTimes(2);
		});

		it.each([
			[
				"GET on ECONNRESET",
				"read ECONNRESET",
				() => client.get(API, ONE_RETRY),
			],
			// A refused connection means the request never left.
			[
				"POST on a refused connection",
				"connect ECONNREFUSED 10.0.0.1:3000",
				() => client.post(API, {}, ONE_RETRY),
			],
		])("should retry a %s", async (_case, message, send) => {
			jest.useFakeTimers();
			jest.spyOn(Math, "random").mockReturnValue(0.5);
			const promise = send();
			errorHandler(new Error(message));
			// Retry sent at 200 ms (random 0.5), times out at 300 ms: answer in between.
			await jest.advanceTimersByTimeAsync(240);
			await expectOk(promise);
			expect(https.request).toHaveBeenCalledTimes(2);
		});

		it("should not re-send a timed-out POST not marked idempotent", async () => {
			jest.useFakeTimers();
			const promise = client.post(API, {}, ONE_RETRY);
			promise.catch(() => undefined);
			await jest.advanceTimersByTimeAsync(150);
			await expect(promise).rejects.toThrow("timed out");
			expect(https.request).toHaveBeenCalledTimes(1);
		});
	});

	describe("gzip and deflate content encoding", () => {
		it.each([
			["gzip", "gzip-compressed-data", gzipSync, true],
			["deflate", "deflate-compressed-data", deflateSync, true],
			["gzip", "not gzip at all", (b: string) => Buffer.from(b), false],
			["gzip", "x".repeat(17 * 1024 * 1024), gzipSync, false],
		])(
			"%s body: ok, corrupt or oversized (case %#)",
			async (encoding, text, compress, ok) => {
				const res = streamResponse({
					"content-type": "text/plain",
					"content-encoding": encoding,
				});
				answerEveryRequest(() => res);

				const result = client.get(URLString.of("https://example.com/data"));
				res.end(compress(text));
				if (ok) {
					await expect(result).resolves.toBe(text);
				} else {
					await expect(result).rejects.toThrow();
				}
			},
			60_000
		);

		it("should decode a multi-byte character split across chunks", async () => {
			const bytes = Buffer.from('{"s":"é€"}');
			const cut = bytes.indexOf(0xe2) + 1;
			const res = streamResponse({ "content-type": "application/json" });
			answerEveryRequest(() => res);

			const result = client.get(URLString.of("https://example.com/data"));
			res.write(bytes.subarray(0, cut));
			res.end(bytes.subarray(cut));
			await expect(result).resolves.toEqual({ s: "é€" });
		});
	});
});
