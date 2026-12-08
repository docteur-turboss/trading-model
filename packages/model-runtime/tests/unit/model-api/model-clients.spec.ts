import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, jest } from "@jest/globals";
import { z } from "zod";
import { daySignals } from "../../fixtures";

const manifestGet = jest.fn<(...args: any[]) => any>();
jest.mock("@trading-model/runtime-http/http-client", () => ({
	HttpClient: { createWithTls: () => ({ get: manifestGet }) },
}));
const FIND = async () => ({ host: "trainer", port: 3000 }) as never;
jest.mock("@trading-model/primitives/service-identity", () => ({
	HostPort: {
		toAddress: (t: { host: string; port: number }) => `${t.host}:${t.port}`,
	},
}));

import { ScraperClient } from "../../../src/model-api/scraper-client";
import { TrainerClient } from "../../../src/model-api/trainer-client";
import {
	PriceSchema,
	VolumeSchema,
} from "../../../src/schemas/primitives.schema";

const TLS = { keyPath: "k", certPath: "c", caPath: "ca" } as never;

const VERSION = "20261101T000000Z-aaaaaaaaaaaa";

describe("TrainerClient", () => {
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

		const client = new TrainerClient(z.object({}).loose(), root);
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

	const candles = (symbol = "BTCUSDT", from = 0, to = 119_999, ms = 60_000) =>
		new ScraperClient(TLS, FIND).candles(symbol, from, to, ms);

	it("reads the window up to `to` exclusive, page after page, one-minute candles once", async () => {
		manifestGet.mockReset();
		manifestGet
			.mockResolvedValueOnce({
				rows: [row(0), row(0), row(1, "1h")],
				nextCursor: "c1",
			})
			.mockResolvedValueOnce({ rows: [row(1)], nextCursor: null });
		const read = await candles();

		expect(read.map((c) => c.timestamp)).toEqual([0, 60_000]);
		expect(String(manifestGet.mock.calls[0][0])).toBe(
			"https://trainer:3000/v2/candles/symbols/BTCUSDT?from=1970-01-01T00:00:00.000Z&to=1970-01-01T00:01:59.999Z&limit=5000"
		);
		expect(String(manifestGet.mock.calls[1][0])).toMatch(/&after=c1$/);
	});
	it("throws on an empty page", async () => {
		manifestGet.mockReset();
		manifestGet.mockResolvedValue(null);
		await expect(candles()).rejects.toThrow("Empty candle page for BTCUSDT");
	});
	it("rejects a page whose candle has a non-positive price", async () => {
		manifestGet.mockReset();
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
		manifestGet.mockReset();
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

it("brands a parsed price and volume without changing them", () => {
	expect([PriceSchema.parse(100.5), VolumeSchema.parse(10)]).toEqual([
		100.5, 10,
	]);
});
