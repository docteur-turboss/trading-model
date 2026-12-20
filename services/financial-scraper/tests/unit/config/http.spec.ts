import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";

let mockRequestUseHandlers: ((...args: any[]) => any)[] = [];
let mockResponseRejectedHandler: (...args: any[]) => Promise<any>;

jest.mock("axios", () => {
	const mockInstance: any = jest.fn<(...args: any[]) => any>();
	mockInstance.interceptors = {
		request: {
			use: jest.fn((fulfilled: any) => {
				mockRequestUseHandlers.push(fulfilled as any);
			}),
		},
		response: {
			use: jest.fn((_fulfilled: any, rejected: any) => {
				mockResponseRejectedHandler = rejected as any;
			}),
		},
	};
	mockInstance.defaults = {};
	return {
		create: jest.fn((..._args: any[]) => mockInstance),
	};
});

jest.mock("../../../src/config/env", () => ({
	ENV: { BINANCE_BASE_URL: "http://binance-stub:8080" },
}));

jest.mock("../../../src/config/metrics", () => ({
	BINANCE_REQUESTS_TOTAL: { inc: jest.fn() },
	BINANCE_REQUEST_DURATION_SECONDS: { observe: jest.fn() },
}));

import { createHttpClient } from "../../../src/config/http";

const AXIOS = jest.requireMock("axios") as {
	create: jest.Mock<(...args: any[]) => any>;
};

describe("createHttpClient", () => {
	let instance: jest.Mock<(...args: any[]) => any>;
	/** The retry interceptor, on a 500 unless told otherwise. */
	const reject = (config: object | undefined, status = 500) =>
		mockResponseRejectedHandler({ config, response: { status } });

	beforeEach(() => {
		mockRequestUseHandlers = [];
		createHttpClient("https://api.example.com");
		instance = AXIOS.create.mock.results.at(-1)?.value;
		instance.mockClear();
	});

	afterEach(() => {
		jest.useRealTimers();
		jest.restoreAllMocks();
	});

	it("caps the response body size", () => {
		expect(AXIOS.create.mock.calls.at(-1)?.[0]).toMatchObject({
			maxContentLength: 5 * 1024 * 1024,
		});
	});

	it("waits the exponential backoff before retrying", async () => {
		jest.useFakeTimers();
		// random 0.5 gives jitter 0: third retry waits exactly 300 * 4 = 1200 ms
		jest.spyOn(Math, "random").mockReturnValue(0.5);
		const promise = reject({ retryCount: 2 });
		jest.advanceTimersByTime(1000);
		await Promise.resolve();
		expect(instance).not.toHaveBeenCalled();
		jest.advanceTimersByTime(20000);
		await promise;
		expect(instance).toHaveBeenCalledTimes(1);
	});

	it("sends no retry once the signal fires, even during the backoff", async () => {
		const abort = new AbortController();
		const error = {
			config: { retryCount: 2, signal: abort.signal },
			response: { status: 500 },
		};
		const promise = mockResponseRejectedHandler(error);
		abort.abort();
		await expect(promise).rejects.toBe(error);
		expect(() => mockResponseRejectedHandler(error)).toThrow();
		expect(instance).not.toHaveBeenCalled();
	});

	// Binance WAF, IP ban, weight limit, then the give-ups.
	it.each([
		["on 403", { retryCount: 0 }, 403],
		["on 418", { retryCount: 0 }, 418],
		["on 429", { retryCount: 0 }, 429],
		["after max retries", { retryCount: 5 }, 500],
		["without a config", undefined, 500],
	])("does not retry %s", (_label, config, status) => {
		expect(() => reject(config, status)).toThrow();
		expect(instance).not.toHaveBeenCalled();
	});

	it("stamps the deadline once per request and the retry check enforces it", () => {
		jest.useFakeTimers();
		const stamp = mockRequestUseHandlers[2];
		const config: any = { retryCount: 1 };
		stamp(config);
		expect(config.deadline).toBe(Date.now() + 45_000);
		jest.advanceTimersByTime(40_000);
		stamp(config);
		expect(config.deadline).toBe(Date.now() + 5000);
		expect(() => reject(config)).toThrow();
	});
});
