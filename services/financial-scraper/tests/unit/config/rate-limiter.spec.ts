import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";

jest.mock("../../../src/infrastructure/config/env", () => ({
	ENV: { BINANCE_BASE_URL: "http://binance-stub:8080" },
}));

import { AxiosError } from "axios";
import { createHttpClient } from "../../../src/config/http";
import {
	BINANCE_REQUEST_DURATION_SECONDS,
	BINANCE_REQUESTS_TOTAL,
} from "../../../src/config/metrics";
import { acquireToken } from "../../../src/config/rate-limiter";

describe("acquireToken", () => {
	beforeEach(() => {
		jest.useFakeTimers();
	});
	afterEach(() => {
		jest.useRealTimers();
	});

	it("counts each attempt once and times the network call, not the token wait", async () => {
		const url = "https://metrics.test";
		const inc = jest.spyOn(BINANCE_REQUESTS_TOTAL, "inc");
		const observe = jest.spyOn(BINANCE_REQUEST_DURATION_SECONDS, "observe");
		const nodeEnv = process.env.NODE_ENV;
		process.env.NODE_ENV = "production";
		const client = createHttpClient(url);
		process.env.NODE_ENV = nodeEnv;
		let attempts = 0;
		client.defaults.adapter = async (config) => {
			const status = ++attempts === 1 ? 500 : 200;
			const response = {
				data: {},
				status,
				statusText: "",
				headers: {},
				config,
			};
			if (status === 500) {
				throw new AxiosError("down", "ERR", config, null, response);
			}
			return response;
		};
		await acquireToken(url, 1200);
		const request = client.get("/api/v3/klines");
		await jest.advanceTimersByTimeAsync(5000);
		await request;
		expect(inc.mock.calls).toEqual([
			[{ endpoint: "klines", status: "500" }],
			[{ endpoint: "klines", status: "200" }],
		]);
		expect(observe.mock.calls).toEqual([
			[{ endpoint: "klines" }, 0],
			[{ endpoint: "klines" }, 0],
		]);
	});

	it("serves a heavy request before the light ones that arrived after it", async () => {
		const url = "https://fifo.test";
		await acquireToken(url, 1195);
		const served: number[] = [];
		const ask = (weight: number) =>
			acquireToken(url, weight).then(() => served.push(weight));
		const all = Promise.all([ask(10), ask(1), ask(1)]);
		await jest.advanceTimersByTimeAsync(2000);
		await all;
		expect(served).toEqual([10, 1, 1]);
	});

	it.each([
		["a success", 200],
		["a 429", 429],
	])(
		"lowers the balance to X-MBX-USED-WEIGHT-1M on %s response",
		async (_n, status) => {
			const url = `https://sync-${status}.test`;
			const headers = { "x-mbx-used-weight-1m": "1190" };
			const client = createHttpClient(url);
			client.defaults.adapter = async (config) => {
				const response = { data: {}, status, statusText: "", headers, config };
				if (status >= 400) {
					throw new AxiosError(
						"limited",
						"ERR_BAD_REQUEST",
						config,
						null,
						response
					);
				}
				return response;
			};
			await client.get("/x").catch(() => undefined);
			let served = false;
			void acquireToken(url, 100).then(() => {
				served = true;
			});
			await jest.advanceTimersByTimeAsync(1000);
			expect(served).toBe(false);
			await jest.advanceTimersByTimeAsync(4000);
			expect(served).toBe(true);
		}
	);

	it("rejects a waiting request on abort and lets the next one through", async () => {
		const url = "https://abort.test";
		await acquireToken(url, 1195);
		const abort = new AbortController();
		const waiting = acquireToken(url, 100, abort.signal);
		const rejected = expect(waiting).rejects.toThrow();
		const next = acquireToken(url, 1);
		await jest.advanceTimersByTimeAsync(1000);
		abort.abort();
		await rejected;
		await jest.advanceTimersByTimeAsync(1000);
		await expect(next).resolves.toBeUndefined();
	});
});
