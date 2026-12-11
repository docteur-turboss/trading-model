import { expect, it, jest } from "@jest/globals";

const get = jest.fn<(...args: any[]) => any>();
jest.mock("@trading-model/runtime-http/http-client", () => ({
	serviceUrl: (name: string, path: string) => `https://${name}:3000${path}`,
	HttpClient: { createWithTls: () => ({ get }) },
}));

import { HTTP_STATUS } from "@trading-model/contracts/http-status";
import {
	createHttpClientError,
	createHttpClientTimeoutError,
} from "@trading-model/runtime-http/http-client-errors";
import { ScraperPrices } from "../../src/adapters/outbound/scraper-prices";
import { RiskLimits } from "../../src/domain/limits";

const NOW = Date.parse("2026-11-20T10:00:30Z");
const prices = new ScraperPrices({} as never, () => NOW);
const row = (symbol: string, close: number, closeTimestamp: string) => ({
	symbol,
	close,
	closeTimestamp,
});
const lastUrl = () => get.mock.calls[get.mock.calls.length - 1][0];

it("prices all symbols with one call to the source the models train on, dropping a candle older than the halt threshold or ahead of the clock", async () => {
	get.mockResolvedValue({
		rows: [
			row("BTCUSDT", 60_100, "2026-11-20T09:59:59.999Z"),
			row("ETHUSDT", 3_000, "2026-11-19T09:59:59.999Z"),
			row("SOLUSDT", 150, "2026-11-20T10:00:59.999Z"), // ahead of this clock
		],
	});
	expect(await prices.latest(["BTCUSDT", "ETHUSDT", "SOLUSDT"])).toEqual({
		BTCUSDT: { price: 60_100, at: Date.parse("2026-11-20T09:59:59.999Z") },
	});
	expect(get).toHaveBeenCalledTimes(1);
	expect(lastUrl()).toContain(
		"/v2/candles/latest?symbols=BTCUSDT%2CETHUSDT%2CSOLUSDT&source=binance"
	);
});

it("filters the read on the interval of the model's bars and keeps a candle of 2 bars", async () => {
	// 24 h old, 2 bars of a day
	get.mockResolvedValue({
		rows: [row("BTCUSDT", 1, "2026-11-19T10:00:00.000Z")],
	});
	const read = await prices.latest(["BTCUSDT"], 86_400_000);
	expect(lastUrl()).toContain("&interval=1d");
	expect(read.BTCUSDT.price).toBe(1);
});

it.each([
	[
		"a 500",
		createHttpClientError("HTTP 500", HTTP_STATUS.INTERNAL_SERVER_ERROR),
	],
	["a timeout", createHttpClientTimeoutError("timeout", 5_000)],
])("rethrows %s", async (_, error) => {
	get.mockReset();
	get.mockRejectedValue(error);
	await expect(prices.latest(["BTCUSDT"])).rejects.toBe(error);
	expect(get).toHaveBeenCalledTimes(1);
});

it("bounds the price call under the default submit deadline, retry included (#2299)", async () => {
	get.mockClear();
	get.mockResolvedValue({ rows: [] });
	await prices.latest(["BTCUSDT"]);
	const { timeoutMs, retryCount } = get.mock.calls[0][1];
	// Worst case: every attempt times out, plus the first backoff (200 ms + 20 % jitter).
	const worstMs = timeoutMs * (retryCount + 1) + 240;
	expect(retryCount).toBeGreaterThanOrEqual(1);
	expect(worstMs).toBeLessThan(
		RiskLimits.shape.submitTimeoutMs.parse(undefined)
	);
});
