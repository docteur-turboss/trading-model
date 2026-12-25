import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { z } from "zod";
import { daySignals } from "../fixtures";

const manifestGet = jest.fn<(...args: any[]) => any>();
jest.mock("@trading-model/runtime-http/http-client", () => ({
	serviceUrl: (name: string, path: string) => `https://${name}:3000${path}`,
	HttpClient: { createWithTls: () => ({ get: manifestGet }) },
}));

import { ScraperClient } from "../../../src/model-api/scraper-client";
import { ModelArtifactReader } from "../../../src/model-artifact-reader";

const TLS = { keyPath: "k", certPath: "c", caPath: "ca" } as never;

const VERSION = "20261101T000000Z-aaaaaaaaaaaa";

describe("ModelArtifactReader", () => {
	it("reads manifest and weights from the store, and fails on an absent model", async () => {
		const root = mkdtempSync(join(tmpdir(), "models-"));
		const dir = join(root, "BTCUSDT", VERSION);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "weights.f32"), Buffer.from([1, 2, 3, 4]));
		copyFileSync(
			join(
				__dirname,
				"../../../../../tests/e2e/fixtures/models/ETHUSDT/20261127T000000Z-d3a6453ea857/manifest.json"
			),
			join(dir, "manifest.json")
		);

		const client = new ModelArtifactReader(z.object({}).loose(), root);
		const { bytes } = await client.weights("BTCUSDT", VERSION);
		expect([...bytes]).toEqual([1, 2, 3, 4]);
		await client.manifest("BTCUSDT", VERSION);
		const absent = "20261102T000000Z-bbbbbbbbbbbb";
		await expect(client.manifest("BTCUSDT", absent)).rejects.toThrow(
			/No manifest/
		);
		await expect(client.weights("BTCUSDT", absent)).rejects.toThrow(
			/No weights/
		);
	});
});

describe("ScraperClient", () => {
	const row = (minute: number, interval = "1m") => ({
		interval,
		open: 1,
		high: 2,
		low: 0.5,
		close: 1.5,
		volume: 10,
		timestamp: new Date(minute * 60_000).toISOString(),
		closeTimestamp: new Date(minute * 60_000 + 59_999).toISOString(),
	});

	beforeEach(() => {
		manifestGet.mockReset();
	});
	const candles = (symbol = "BTCUSDT", from = 0, to = 119_999, ms = 60_000) =>
		new ScraperClient(TLS).candles(symbol, from, to, ms);

	it("reads the window up to `to` exclusive, page after page, one-minute candles once", async () => {
		manifestGet
			.mockResolvedValueOnce({
				rows: [row(0), row(0), row(1, "1h")],
				nextCursor: "c1",
			})
			.mockResolvedValueOnce({ rows: [row(1)], nextCursor: null });
		const read = await candles();

		expect(read.map((c) => c.timestamp)).toEqual([0, 60_000]);
		expect(String(manifestGet.mock.calls[0][0])).toBe(
			"https://financial-scraper:3000/v2/candles/symbols/BTCUSDT?from=1970-01-01T00:00:00.000Z&to=1970-01-01T00:01:59.999Z&limit=5000"
		);
		expect(String(manifestGet.mock.calls[1][0])).toMatch(/&after=c1$/);
	});
	it("reads order books page after page, from 1 ms after the last one", async () => {
		const book = (timestamp: number) => ({ timestamp, bids: [], asks: [] });
		manifestGet
			.mockResolvedValueOnce({ rows: [book(5)], truncated: true })
			.mockResolvedValueOnce({ rows: [], truncated: false })
			.mockResolvedValueOnce({ rows: [book(9)], truncated: false });

		const { books } = await new ScraperClient(TLS).marketRecords(
			"BTCUSDT",
			0,
			10
		);

		expect(books.map((b) => b.timestamp)).toEqual([5, 9]);
		expect(String(manifestGet.mock.calls[2][0])).toContain(
			"from=1970-01-01T00:00:00.006Z"
		);
	});
	it("reads trade bars page after page and throws on an empty page", async () => {
		const bar = (timestamp: number) => ({
			timestamp,
			tradeCount: 2,
			volume: 3,
			buyVolume: 1,
			maxTradeQuantity: 2,
		});
		const client = new ScraperClient(TLS);
		manifestGet.mockImplementation(async (url) =>
			String(url).includes("order-books")
				? { rows: [], truncated: false }
				: String(url).includes("from=1970-01-01T00:00:00.000Z")
					? { rows: [bar(0)], truncated: true }
					: { rows: [bar(60_000)], truncated: false }
		);

		const { trades } = await client.marketRecords("BTCUSDT", 0, 120_000);

		expect(trades.map((b) => b.timestamp)).toEqual([0, 60_000]);
		expect(String(manifestGet.mock.calls[1][0])).toBe(
			"https://financial-scraper:3000/v2/trade-bars/symbols/BTCUSDT?from=1970-01-01T00:00:00.000Z&to=1970-01-01T00:02:00.000Z&limit=5000"
		);
		expect(String(manifestGet.mock.calls[2][0])).toContain(
			"from=1970-01-01T00:00:00.001Z"
		);
		manifestGet.mockResolvedValue(null);
		await expect(client.marketRecords("BTCUSDT", 0, 1)).rejects.toThrow(
			"Empty page of /v2/"
		);
	});
	it("throws on an empty page", async () => {
		manifestGet.mockResolvedValue(null);
		await expect(candles()).rejects.toThrow("Empty candle page for BTCUSDT");
	});
	it("rejects a page whose candle has a non-positive price", async () => {
		manifestGet.mockImplementation(async (_u, _o, schema) =>
			schema.parse({
				rows: [{ ...row(0), source: "binance", market: "spot", open: -1 }],
				nextCursor: null,
			})
		);
		await expect(candles()).rejects.toThrow();
	});
	it("rebuilds daily bars from signals: bars from `from`, nothing observed after `to`", async () => {
		const day = (date: string, close: number) =>
			daySignals(date, {
				open: close,
				high: close,
				low: close,
				close,
				volume: 1,
			});
		manifestGet.mockResolvedValue({
			signals: [
				...day("2026-03-10", 1),
				...day("2026-03-11", 2),
				...day("2026-03-12", 3),
				...day("2026-03-13", 4),
			],
			truncated: false,
		});
		const bars = await candles(
			"AAPL",
			Date.parse("2026-03-11T00:00:00Z"),
			Date.parse("2026-03-13T00:00:00Z"),
			86_400_000
		);

		expect(bars.map((bar) => bar.close)).toEqual([2, 3]);
	});
});
