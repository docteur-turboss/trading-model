import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import { createRestApiWorker } from "../../../../../src/adapters/outbound/signal-sources/rest-api.worker";
import {
	InvalidPayloadError,
	NOT_MODIFIED,
} from "../../../../../src/domain/ports/signal-source.port";
import type { Source } from "../../../../../src/domain/signals";

const KEY = "s3cr3t-key-value";
const SOURCE_URL = "https://source.test/path";
const request = (url: string) => ({
	subject: { assetId: "BTC" },
	dimension: "market" as const,
	url,
	params: {},
});
const QUERY_AUTH = {
	type: "api_key",
	env: "SIGNAL_KEY_TEST",
	in: "query",
	name: "api_key",
} as const;

const fetchMock = jest.spyOn(globalThis, "fetch");

/** Answers the next request with this body and status. */
function answer(...response: ConstructorParameters<typeof Response>) {
	fetchMock.mockResolvedValueOnce(new Response(...response));
}

/** Headers of the last request sent. */
function sentHeaders() {
	return fetchMock.mock.calls.at(-1)?.[1]?.headers as Record<string, string>;
}

function fetchUrl(
	auth: Source["accessPolicy"]["auth"] = "none",
	body?: Pick<Source, "format" | "delimiter">,
	worker = createRestApiWorker("trading-model-test ops@example.org", 3)
) {
	return worker(request(SOURCE_URL), auth, body);
}

describe("rest_api worker", () => {
	afterEach(() => {
		fetchMock.mockReset();
	});
	afterAll(() => {
		fetchMock.mockRestore();
	});

	it("returns the JSON body and identifies itself", async () => {
		answer('{"lastPrice":"1.5"}');
		await expect(fetchUrl()).resolves.toEqual({ lastPrice: "1.5" });
		expect(sentHeaders()).toMatchObject({
			"user-agent": "trading-model-test ops@example.org",
			accept: "application/json",
		});
	});

	it("retries a timeout in the same call, and gives up after 3 attempts", async () => {
		const timeout = () =>
			Promise.reject(
				Object.assign(new Error("timed out"), { name: "TimeoutError" })
			);
		fetchMock.mockImplementationOnce(timeout).mockImplementationOnce(timeout);
		answer('{"lastPrice":"1.5"}');
		await expect(fetchUrl()).resolves.toEqual({ lastPrice: "1.5" });
		expect(fetchMock).toHaveBeenCalledTimes(3);
		fetchMock.mockReset().mockImplementation(timeout);
		await expect(fetchUrl()).rejects.toThrow("TimeoutError from source.test");
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it("retries a 503 after 5 s, and rejects it after 3 attempts", async () => {
		jest.useFakeTimers();
		try {
			answer("", { status: 503 });
			answer('{"lastPrice":"1.5"}');
			const ok = fetchUrl();
			await jest.advanceTimersByTimeAsync(5000);
			await expect(ok).resolves.toEqual({ lastPrice: "1.5" });
			fetchMock.mockReset();
			for (let i = 0; i < 3; i++) {
				answer("", { status: 503 });
			}
			const failed = fetchUrl().catch((e: unknown) => e);
			await jest.advanceTimersByTimeAsync(10_000);
			await expect(failed).resolves.toMatchObject({ status: 503 });
			expect(fetchMock).toHaveBeenCalledTimes(3);
		} finally {
			jest.useRealTimers();
		}
	});

	it("rejects a 429 with its Retry-After, never an empty body (Retry-After: 5)", async () => {
		answer("Please limit requests to one every 5 seconds", {
			status: 429,
			headers: { "retry-after": "5" },
		});
		await expect(fetchUrl()).rejects.toMatchObject({
			name: "HttpStatusError",
			status: 429,
			retryAfter: "5",
		});
	});

	it("rejects a 202 with an empty body as a fetch failure, with status, type and size", async () => {
		answer("", { status: 202, headers: { "content-type": "text/html" } });
		await expect(fetchUrl()).rejects.toMatchObject({
			name: "HttpStatusError",
			status: 202,
			message: expect.stringContaining(
				"HTTP 202 from source.test, text/html, 0 bytes"
			),
		});
	});

	it("rejects a 200 feed without markup as an invalid payload, with status, type and size", async () => {
		answer("Please wait", { headers: { "content-type": "text/plain" } });
		await expect(fetchUrl("none", { format: "text" })).rejects.toMatchObject({
			name: "InvalidPayloadError",
			message: expect.stringContaining(
				"HTTP 200 from source.test, text/plain, 11 bytes"
			),
		});
	});

	it("aborts the request in flight when the caller's signal is aborted", async () => {
		const controller = new AbortController();
		answer("{}");
		const call = createRestApiWorker("ua", 3)(
			request(SOURCE_URL),
			"none",
			undefined,
			controller.signal
		);
		controller.abort();
		await call;
		expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
	});

	it("decodes a declared CSV body and sends a CSV Accept", async () => {
		answer('a;b\r\n"x;1";"say ""hi"""\r\n2;3');
		await expect(
			fetchUrl("none", { format: "csv", delimiter: ";" })
		).resolves.toEqual([
			{ a: "x;1", b: 'say "hi"' },
			{ a: "2", b: "3" },
		]);
		expect(sentHeaders().accept).toBe("text/csv");
	});

	it("returns raw text, rejects with an InvalidPayloadError on a body that is not JSON", async () => {
		const html = "<!DOCTYPE html><title>moved</title>";
		answer(html);
		await expect(fetchUrl("none", { format: "text" })).resolves.toBe(html);
		answer(html);
		await expect(fetchUrl()).rejects.toBeInstanceOf(InvalidPayloadError);
	});

	it("refuses a body over the bound, and stops reading it", async () => {
		let chunksRead = 0;
		// 1 MB chunks, as many as asked for: stops when the reader gives up.
		answer(
			new ReadableStream({
				pull(controller) {
					chunksRead++;
					controller.enqueue(new Uint8Array(1024 * 1024));
				},
			})
		);
		const big = fetchUrl("none", { format: "text" });
		await expect(big).rejects.toThrow(/over/);
		await expect(big).rejects.not.toBeInstanceOf(InvalidPayloadError);
		expect(chunksRead).toBeLessThan(20);
	});

	it("sends confirmed validators back, 200 after a 304 replaces them, restart forgets them", async () => {
		const worker = createRestApiWorker("ua", 3);
		const run = (status: number, etag: string, w = worker) => {
			answer(status === 304 ? null : '{"n":1}', { status, headers: { etag } });
			return w(request(SOURCE_URL), "none");
		};
		await expect(run(200, '"v1"')).resolves.toEqual({ n: 1 });
		// Not confirmed (body not stored): the next call is complete.
		await expect(run(200, '"v1"')).resolves.toEqual({ n: 1 });
		expect(sentHeaders()["if-none-match"]).toBeUndefined();
		worker.confirm?.(SOURCE_URL);
		await expect(run(304, '"v1"')).resolves.toBe(NOT_MODIFIED);
		expect(sentHeaders()["if-none-match"]).toBe('"v1"');
		await expect(run(200, '"v2"')).resolves.toEqual({ n: 1 });
		worker.confirm?.(SOURCE_URL);
		await expect(run(304, '"v2"')).resolves.toBe(NOT_MODIFIED);
		expect(sentHeaders()["if-none-match"]).toBe('"v2"');
		const restarted = createRestApiWorker("ua", 3);
		await expect(run(200, '"v2"', restarted)).resolves.toEqual({ n: 1 });
		expect(sentHeaders()["if-none-match"]).toBeUndefined();
	});

	describe("API key", () => {
		beforeAll(() => {
			process.env.SIGNAL_KEY_TEST = KEY;
		});
		afterAll(() => {
			delete process.env.SIGNAL_KEY_TEST;
		});

		it("goes in the declared header", async () => {
			answer("{}");
			await fetchUrl({ ...QUERY_AUTH, in: "header", name: "x-key" });
			expect(sentHeaders()["x-key"]).toBe(KEY);
			expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe("error");
		});

		it("is in no error: a 401 and a network failure name the host only", async () => {
			answer("bad key", { status: 401 });
			await expect(fetchUrl(QUERY_AUTH)).rejects.toThrow(
				/^HTTP 401 from source\.test$/
			);
			expect(String(fetchMock.mock.calls[0]?.[0])).toContain(KEY);

			fetchMock.mockRejectedValueOnce(new TypeError(`fetch failed: ${KEY}`));
			const failure = (await fetchUrl(QUERY_AUTH).catch(
				(e: Error) => e
			)) as Error;
			expect(JSON.stringify([failure.message, failure.stack])).not.toContain(
				KEY
			);
		});
	});
});
