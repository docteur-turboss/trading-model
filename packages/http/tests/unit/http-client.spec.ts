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
import { runWithCorrelationId } from "@trading-model/http/correlation-id";
import { HttpClient } from "@trading-model/http/http-client";
import type {
	PositiveInt,
	ServiceId,
} from "@trading-model/primitives/primitives";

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

function streamResponse(headers: Record<string, string>) {
	return Object.assign(new PassThrough(), { statusCode: 200, headers });
}

describe("HttpClient", () => {
	let client: HttpClient;
	let requestCallback: ((res: any) => void) | null;
	let mockReq: any;
	let errorHandler: ((err: Error) => void) | null;
	let lastRequestOptions: any;

	afterEach(() => {
		jest.useRealTimers();
	});

	beforeEach(() => {
		requestCallback = null;
		errorHandler = null;
		lastRequestOptions = null;
		mockReq = {
			...idleRequest(),
			on: jest.fn((event: string, cb: (...args: any[]) => void) => {
				if (event === "error") {
					errorHandler = cb as (err: Error) => void;
				}
				return mockReq;
			}),
		};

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
		(requestCallback as any)(fakeResponse(statusCode, body, contentType));
	}

	/** Sends `count` single-attempt calls that each fail with a socket error. */
	async function failCalls(
		url: URLString,
		count: number,
		options: { serviceName?: ServiceId } = {},
		message = "ECONNRESET"
	) {
		for (let i = 0; i < count; i++) {
			const promise = client.get(url, { retryCount: 0, ...options });
			errorHandler!(new Error(message));
			await expect(promise).rejects.toThrow(message);
		}
	}

	describe("constructor", () => {
		it("should read TLS files synchronously, never with fs.promises", () => {
			const tlsClient = new HttpClient({
				caPath: "/path/to/ca.pem" as FilePath,
				certPath: "/path/to/cert.pem" as FilePath,
				keyPath:
					"-----BEGIN RSA PRIVATE KEY-----\n/path/to/key.pem" as FilePath,
			});

			expect((fs as any).promises.readFile).not.toHaveBeenCalled();
			expect(tlsClient).toBeInstanceOf(HttpClient);
		});

		it("should not read TLS files when tlsConfig is empty", () => {
			(fs as any).promises.readFile.mockClear();

			new HttpClient({});

			expect((fs as any).promises.readFile).not.toHaveBeenCalled();
		});
	});

	describe("outgoing propagation", () => {
		it("should inject x-correlation-id from the async context", async () => {
			const promise: Promise<void> = runWithCorrelationId(
				"corr-123" as CorrelationId,
				() => client.get(URLString.of("https://example.com/api"))
			);
			simulateResponse(200, "{}", "application/json");

			await promise;

			expect(lastRequestOptions.headers[HTTP_HEADERS.CORRELATION_ID]).toBe(
				"corr-123"
			);
		});

		it("should prefer an explicit x-correlation-id header over the context", async () => {
			const promise: Promise<void> = runWithCorrelationId(
				"ctx-id" as CorrelationId,
				() =>
					client.get(URLString.of("https://example.com/api"), {
						headers: { [HTTP_HEADERS.CORRELATION_ID]: "explicit-id" },
					})
			);
			simulateResponse(200, "{}", "application/json");

			await promise;

			expect(lastRequestOptions.headers[HTTP_HEADERS.CORRELATION_ID]).toBe(
				"explicit-id"
			);
		});

		it("should inject a W3C traceparent header from the active span context", async () => {
			const promise = client.get(URLString.of("https://example.com/api"));
			simulateResponse(200, "{}", "application/json");

			await promise;

			expect(lastRequestOptions.headers.traceparent).toBe(
				"00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
			);
		});
	});

	describe("get", () => {
		it("should make a GET request", async () => {
			const promise = client.get(URLString.of("https://example.com/api"), {
				timeoutMs: 1000 as DurationMs,
			});
			simulateResponse(
				200,
				JSON.stringify({ data: "test" }),
				"application/json"
			);

			await expect(promise).resolves.toEqual({ data: "test" });
		});

		it("should reject on HTTP error status", async () => {
			const promise = client.get(URLString.of("https://example.com/api"));
			simulateResponse(404, "", "text/plain");

			await expect(promise).rejects.toMatchObject({ name: "HttpClientError" });
		});

		it("should reject on request error", async () => {
			const inc = jest.spyOn(outboundRequestsTotal, "inc");
			const promise = client.get(URLString.of("https://example.com/api"), {
				retryCount: 0 as PositiveInt,
			});
			errorHandler!(new Error("connection failed"));

			await expect(promise).rejects.toThrow("connection failed");
			expect(inc).toHaveBeenCalledWith(
				expect.objectContaining({ status: "error" })
			);
			inc.mockRestore();
		});

		it("should reject a non-Error request failure as an Error", async () => {
			const promise = client.get(URLString.of("https://example.com/api"), {
				retryCount: 0,
			});
			errorHandler!("something went wrong" as any);
			await expect(promise).rejects.toThrow("something went wrong");
		});

		it("should reject on timeout", async () => {
			jest.useFakeTimers();
			const promise = client.get(URLString.of("https://example.com/api"), {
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
			const promise = client.get(URLString.of("https://example.com/api"));
			simulateResponse(200, "{invalid json}", "application/json");

			await expect(promise).rejects.toThrow(SyntaxError);
		});

		it("should handle response without content-type header", async () => {
			const promise = client.get(URLString.of("https://example.com/api"));
			simulateResponse(200, "raw-string-data");

			await expect(promise).resolves.toBe("raw-string-data");
		});

		it("should clear the deadline timer when the request closes", async () => {
			const clearSpy = jest.spyOn(global, "clearTimeout");
			const promise = client.get(URLString.of("https://example.com/api"), {
				timeoutMs: 1000 as DurationMs,
			});
			simulateResponse(200, JSON.stringify({ ok: true }), "application/json");
			const closeCall = mockReq.on.mock.calls.find(
				(c: unknown[]) => c[0] === "close"
			);
			(closeCall![1] as () => void)();
			await promise;
			expect(clearSpy).toHaveBeenCalled();
			clearSpy.mockRestore();
		});

		it("should throw a generic error when retryCount < 0 (no attempt)", async () => {
			const promise = client.get(URLString.of("https://example.com/api"), {
				retryCount: -1,
			});
			await expect(promise).rejects.toThrow("Request failed");
		});
	});

	describe("post", () => {
		it("should make a POST request with body", async () => {
			const promise = client.post(URLString.of("https://example.com/api"), {
				name: "test",
			});
			simulateResponse(201, JSON.stringify({ id: 1 }), "application/json");

			await expect(promise).resolves.toEqual({ id: 1 });
			expect(mockReq.write).toHaveBeenCalledWith(
				JSON.stringify({ name: "test" })
			);
		});

		it("should send bigint values as decimal strings and Sets as arrays", async () => {
			const promise = client.post(URLString.of("https://example.com/api"), {
				tradeId: 9007199254740993n,
				bids: new Set([{ price: 1 }]),
			});
			simulateResponse(204, "", "text/plain");

			await promise;
			expect(mockReq.write).toHaveBeenCalledWith(
				'{"tradeId":"9007199254740993","bids":[{"price":1}]}'
			);
		});

		it("should handle 204 No Content", async () => {
			const promise = client.post(URLString.of("https://example.com/api"));
			simulateResponse(204, "", "text/plain");

			await expect(promise).resolves.toBeUndefined();
		});
	});

	describe("delete", () => {
		it("should make a DELETE request", async () => {
			const promise = client.delete(URLString.of("https://example.com/api/1"));
			simulateResponse(200, "true", "text/plain");

			await expect(promise).resolves.toBe("true");
		});
	});

	describe("schema validation", () => {
		const url = URLString.of("https://example.com/api");

		it("should validate JSON response with schema", async () => {
			const promise = client.get(
				url,
				undefined,
				z.object({ data: z.string() })
			);
			simulateResponse(
				200,
				JSON.stringify({ data: "test" }),
				"application/json"
			);

			await expect(promise).resolves.toEqual({ data: "test" });
		});

		it("should reject when JSON response does not match schema", async () => {
			const promise = client.get(
				url,
				undefined,
				z.object({ data: z.string() })
			);
			simulateResponse(200, JSON.stringify({ data: 123 }), "application/json");

			await expect(promise).rejects.toThrow(z.ZodError);
		});

		it("should validate non-JSON response with schema", async () => {
			const promise = client.get(url, undefined, z.literal("raw-string"));
			simulateResponse(200, "raw-string");

			await expect(promise).resolves.toBe("raw-string");
		});

		it("should reject when non-JSON response does not match schema", async () => {
			const promise = client.get(url, undefined, z.literal("expected"));
			simulateResponse(200, "actual");

			await expect(promise).rejects.toThrow(z.ZodError);
		});

		it("should validate post response with schema", async () => {
			const promise = client.post(
				url,
				{ name: "test" },
				undefined,
				z.object({ id: z.number(), name: z.string() })
			);
			simulateResponse(
				201,
				JSON.stringify({ id: 1, name: "test" }),
				"application/json"
			);

			await expect(promise).resolves.toEqual({ id: 1, name: "test" });
		});
	});

	describe("createWithTls", () => {
		it("should create HttpClient with TLS paths (lazy load)", () => {
			(fs as any).promises.readFile.mockClear();

			const client = HttpClient.createWithTls({
				caPath: "/etc/ca.pem" as FilePath,
				certPath: "/etc/cert.pem" as FilePath,
				keyPath: "/etc/key.pem" as FilePath,
			});

			expect(client).toBeInstanceOf(HttpClient);
			expect((fs as any).promises.readFile).not.toHaveBeenCalled();
		});
	});

	describe("TLS", () => {
		it("should throw descriptive error when TLS file cannot be read", () => {
			(
				fs.readFileSync as jest.Mock<(...args: any[]) => any>
			).mockImplementationOnce(() => {
				throw new Error("ENOENT: no such file");
			});

			expect(
				() => new HttpClient({ caPath: "/bad/path.pem" as FilePath })
			).toThrow('Failed to read TLS CA certificate from "/bad/path.pem"');
		});

		it("should not re-read TLS files per request (cached, see http-tls-loader.spec)", async () => {
			const tlsClient = new HttpClient({
				caPath: "/etc/ca.pem" as FilePath,
				certPath: "/etc/cert.pem" as FilePath,
				keyPath: "/etc/key.pem" as FilePath,
			});
			(fs.readFileSync as jest.Mock<(...args: any[]) => any>).mockClear();

			const promise = tlsClient.get(URLString.of("https://example.com/api"));
			simulateResponse(200, JSON.stringify({ ok: true }), "application/json");
			await promise;

			expect(fs.readFileSync).not.toHaveBeenCalled();
		});

		it("should pass the rotated SVID to the next request", async () => {
			const tlsClient = new HttpClient({
				certPath: "/etc/cert.pem" as FilePath,
				keyPath: "/etc/key.pem" as FilePath,
			});
			const load = jest
				.spyOn(tlsLoader, "loadTlsPemBundleSync")
				.mockReturnValueOnce({ certPem: "cert-1", keyPem: "key-1" } as never)
				.mockReturnValueOnce({ certPem: "cert-2", keyPem: "key-2" } as never);
			const url = URLString.of("https://example.com/api");

			const first = tlsClient.get(url);
			expect(lastRequestOptions).toMatchObject({
				cert: "cert-1",
				key: "key-1",
			});
			simulateResponse(204, "", "application/json");
			await first;
			const second = tlsClient.get(url);
			expect(lastRequestOptions).toMatchObject({
				cert: "cert-2",
				key: "key-2",
			});
			simulateResponse(204, "", "application/json");
			await second;
			load.mockRestore();
		});
	});

	describe("circuit breaker", () => {
		beforeEach(() => {
			requestMock.mockClear();
			jest.useFakeTimers();
		});

		it("should succeed on first request to a hostname", async () => {
			const promise = client.get(
				URLString.of("https://cb-first.example.com/api")
			);
			simulateResponse(200, JSON.stringify({ ok: true }), "application/json");
			await expect(promise).resolves.toEqual({ ok: true });
		});

		it("should reject with circuit open after 5 consecutive failures", async () => {
			const url = URLString.of("https://cb-sequential.example.com/api");
			await failCalls(url, 5);

			const promise = client.get(url, { retryCount: 0 });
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

		it("should not open the circuit on 4xx responses", async () => {
			for (let i = 0; i < 6; i++) {
				const promise = client.get(
					URLString.of("https://cb-4xx.example.com/api"),
					{ retryCount: 0 }
				);
				simulateResponse(404, "{}", "application/json");
				await expect(promise).rejects.not.toThrow("Circuit breaker open");
			}
		});

		it("should open the circuit on socket errors outside the retry list", async () => {
			const url = URLString.of("https://cb-unreach.example.com/api");
			await failCalls(url, 5, {}, "EHOSTUNREACH");
			await expect(client.get(url, { retryCount: 0 })).rejects.toThrow(
				"Circuit breaker open"
			);
		});

		it("should reopen the circuit on a half-open failure", async () => {
			const url = URLString.of("https://cb-reopen.example.com/api");
			await failCalls(url, 5);
			jest.advanceTimersByTime(30_001);
			await failCalls(url, 1);

			requestMock.mockClear();
			await expect(client.get(url, { retryCount: 0 })).rejects.toThrow(
				"Circuit breaker open for cb-reopen.example.com"
			);
			expect(https.request).not.toHaveBeenCalled();
		});

		it("should reset circuit on success after half-open", async () => {
			const url = URLString.of("https://cb-reset.example.com/api");
			await failCalls(url, 5);
			jest.advanceTimersByTime(30_001);

			const promise = client.get(url, { retryCount: 0 });
			simulateResponse(200, JSON.stringify({ ok: true }), "application/json");
			await expect(promise).resolves.toEqual({ ok: true });
		});

		it("should key a named service's circuit by service, whatever the host", async () => {
			const serviceName = "financial-scraper" as unknown as ServiceId;
			await failCalls(
				URLString.of("https://cb-svc-open-host.example.com/api"),
				5,
				{ serviceName }
			);

			await expect(
				client.get(
					URLString.of("https://different-host-for-svc.example.com/api"),
					{ retryCount: 0, serviceName }
				)
			).rejects.toThrow("Circuit breaker open for service financial-scraper");
		});

		it("should reset service circuit on success after cooldown", async () => {
			const url = URLString.of("https://cb-svc-3.example.com/api");
			const serviceName = "audit-logger" as unknown as ServiceId;
			await failCalls(url, 5, { serviceName });
			jest.advanceTimersByTime(30_001);

			const promise = client.get(url, { retryCount: 0, serviceName });
			simulateResponse(200, JSON.stringify({ ok: true }), "application/json");
			await expect(promise).resolves.toEqual({ ok: true });
		});
	});

	describe("retry", () => {
		beforeEach(() => {
			requestMock.mockClear();
		});

		it("should retry on 503 status and eventually succeed", async () => {
			const calls = answerEveryRequest((call) =>
				call <= 2
					? fakeResponse(503, "", "text/plain")
					: fakeResponse(200, JSON.stringify({ ok: true }), "application/json")
			);

			await expect(
				client.get(URLString.of("https://example.com/api"))
			).resolves.toEqual({ ok: true });
			expect(calls()).toBe(3);
		});

		it("should exhaust retries and throw the last error", async () => {
			answerEveryRequest(() => fakeResponse(503, "", "text/plain"));

			const promise = client.get(URLString.of("https://example.com/api"), {
				retryCount: 1 as PositiveInt,
			});
			await expect(promise).rejects.toMatchObject({ name: "HttpClientError" });
		});

		it("should open the circuit after 5 failed attempts, not 5 calls x 4 attempts", async () => {
			const calls = answerEveryRequest(() =>
				fakeResponse(503, "", "text/plain", { "retry-after": "30" })
			);
			for (let i = 0; i < 10; i++) {
				await client
					.get(URLString.of("https://budget.example.com/api"))
					.catch(() => undefined);
			}
			expect(calls()).toBe(5);
		});

		it("should not retry a 429", async () => {
			const calls = answerEveryRequest(() =>
				fakeResponse(429, "", "text/plain", { "retry-after": "30" })
			);
			await expect(
				client.get(URLString.of("https://throttled.example.com/api"))
			).rejects.toMatchObject({ statusCode: 429 });
			expect(calls()).toBe(1);
		});

		it("should treat HttpClientTimeoutError as retryable and succeed on retry", async () => {
			jest.useFakeTimers();
			const promise = client.get(URLString.of("https://example.com/api"), {
				retryCount: 1,
				timeoutMs: 100 as DurationMs,
			});
			await jest.advanceTimersToNextTimerAsync();
			await jest.advanceTimersToNextTimerAsync();
			simulateResponse(200, JSON.stringify({ ok: true }), "application/json");
			await expect(promise).resolves.toEqual({ ok: true });
		});

		it("should retry on ECONNRESET error", async () => {
			jest.useFakeTimers();
			jest.spyOn(Math, "random").mockReturnValue(0.5);
			const promise = client.get(URLString.of("https://example.com/api"), {
				retryCount: 1,
				timeoutMs: 100 as DurationMs,
			});
			errorHandler!(new Error("read ECONNRESET"));
			// Retry sent at 200 ms (random 0.5), times out at 300 ms: answer in between.
			await jest.advanceTimersByTimeAsync(250);
			simulateResponse(200, JSON.stringify({ ok: true }), "application/json");
			await expect(promise).resolves.toEqual({ ok: true });
			jest.restoreAllMocks();
		});

		it("should send the request once with retryCount 0", async () => {
			const promise = client.get(URLString.of("https://example.com/api"), {
				retryCount: 0,
				timeoutMs: 100 as DurationMs,
			});
			errorHandler!(new Error("read ECONNRESET"));
			await expect(promise).rejects.toThrow("ECONNRESET");
			expect(https.request).toHaveBeenCalledTimes(1);
		});
	});

	describe("POST: not idempotent unless marked", () => {
		beforeEach(() => {
			requestMock.mockClear();
			jest.useFakeTimers();
		});

		it("should not re-send a request that timed out", async () => {
			const promise = client.post(
				URLString.of("https://example.com/api"),
				{},
				{ retryCount: 1, timeoutMs: 100 as DurationMs }
			);
			promise.catch(() => undefined);
			await jest.advanceTimersByTimeAsync(150);
			await expect(promise).rejects.toThrow("timed out");
			expect(https.request).toHaveBeenCalledTimes(1);
		});

		it("should retry a refused connection: the request never left", async () => {
			jest.spyOn(Math, "random").mockReturnValue(0.5);
			const promise = client.post(
				URLString.of("https://example.com/api"),
				{},
				{ retryCount: 1, timeoutMs: 100 as DurationMs }
			);
			errorHandler!(new Error("connect ECONNREFUSED 10.0.0.1:3000"));
			await jest.advanceTimersByTimeAsync(240);
			simulateResponse(200, JSON.stringify({ ok: true }), "application/json");
			await expect(promise).resolves.toEqual({ ok: true });
			expect(https.request).toHaveBeenCalledTimes(2);
			jest.restoreAllMocks();
		});

		it("should re-send a timed-out request marked idempotent", async () => {
			const promise = client.post(
				URLString.of("https://example.com/api"),
				{},
				{ retryCount: 1, idempotent: true, timeoutMs: 100 as DurationMs }
			);
			await jest.advanceTimersToNextTimerAsync();
			await jest.advanceTimersToNextTimerAsync();
			simulateResponse(200, JSON.stringify({ ok: true }), "application/json");
			await expect(promise).resolves.toEqual({ ok: true });
			expect(https.request).toHaveBeenCalledTimes(2);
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
