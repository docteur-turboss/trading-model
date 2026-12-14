import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import {
	type ApiRoute,
	responseIssues,
} from "@trading-model/runtime-http/api-route/api-route";
import express from "express";

const selectTickerBy = {
	symbol: jest.fn<(...args: any[]) => any>(),
	at: jest.fn<(...args: any[]) => any>(),
};
const selectCandlesBy = {
	symbol: jest.fn<(...args: any[]) => any>(),
};

jest.mock(
	"../../../../../src/adapters/outbound/persistence/schema/ticker24h.schema",
	() => ({ selectTickerBy })
);
jest.mock(
	"../../../../../src/adapters/outbound/persistence/schema/candles.schema",
	() => ({ selectCandlesBy, selectLatestClosedCandles })
);
const selectLatestClosedCandles = jest.fn<(...args: any[]) => any>();
const selectOrderBooks = jest.fn<(...args: any[]) => any>();
jest.mock(
	"../../../../../src/adapters/outbound/persistence/schema/order-book.schema",
	() => ({ selectOrderBooks })
);
const selectTradeBars = jest.fn<(...args: any[]) => any>();
jest.mock(
	"../../../../../src/adapters/outbound/persistence/schema/trade-bars.schema",
	() => ({ selectTradeBars })
);
const findForAsset = jest.fn<(...args: any[]) => any>();
jest.mock(
	"../../../../../src/adapters/outbound/persistence/signal-store",
	() => ({
		createMySqlSignalStore: () => ({ findForAsset }),
	})
);

import {
	decodeCursor,
	encodeCursor,
	MAX_BOOK_PAGE_LIMIT,
	MAX_PAGE_LIMIT,
	MAX_SIGNALS_PER_ANSWER,
	SCRAPER_API,
} from "../../../../../src/adapters/inbound/http/api-routes";
import { FINANCIAL_ROUTES } from "../../../../../src/adapters/inbound/http/routes";
import { SIGNAL_REGISTRY } from "../../../../../src/config/signal-registry";

const DB = { kind: "pool" };
const AT = new Date("2026-10-28T12:00:00.000Z");
const MARKET = { symbol: "BTCUSDT", market: "crypto", source: "binance" };

/** Rows as the MySQL repositories return them (Dates, internal id). */
const TICKER = {
	id: 1,
	...MARKET,
	open: 1,
	high: 2,
	low: 0.5,
	last: 1.5,
	volume: 10,
	timestamp: AT,
	closeTimestamp: AT,
};
const CANDLE = {
	id: 1,
	...MARKET,
	interval: "1m",
	open: 1,
	high: 2,
	low: 0.5,
	close: 1.5,
	volume: 10,
	trades: 42,
	timestamp: AT,
	closeTimestamp: AT,
};

describe("financial-scraper HTTP API (SCRAPER_API)", () => {
	let server: Server;
	let baseUrl: string;

	beforeAll(async () => {
		const app = express();
		app.use(FINANCIAL_ROUTES(DB as never, SIGNAL_REGISTRY));
		await new Promise<void>((resolve) => {
			server = app.listen(0, () => resolve());
		});
		baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterAll(async () => {
		await new Promise((resolve) => server.close(resolve));
	});

	beforeEach(() => {
		jest.clearAllMocks();
	});

	/** GET the path, check the response against the route's entry. */
	async function get(route: ApiRoute, path: string) {
		const res = await fetch(`${baseUrl}/v2${path}`);
		const body = (await res.json()) as any;
		expect(responseIssues(route, res.status, body)).toEqual([]);
		return { status: res.status, body };
	}

	it.each([
		[SCRAPER_API.tickersAt, "/ticker/timestamp/2026-10-28"],
		[SCRAPER_API.candlesBySymbol, "/candles/symbols/BTCUSDT"],
	] as const)("%#: %s answers documented rows", async (route, path) => {
		selectTickerBy.at.mockResolvedValue([TICKER]);
		selectCandlesBy.symbol.mockResolvedValue([
			{ ...CANDLE, trades: undefined },
		]);

		const { status } = await get(route, path);

		expect(status).toBe(200);
	});

	describe("candles", () => {
		it("queries the latest closed candle of each listed symbol", async () => {
			selectLatestClosedCandles.mockResolvedValue([]);

			const { status } = await get(
				SCRAPER_API.candlesLatest,
				"/candles/latest?symbols=BTCUSDT,,ETHUSDT"
			);

			expect(status).toBe(200);
			expect(selectLatestClosedCandles).toHaveBeenCalledWith(
				DB,
				["BTCUSDT", "ETHUSDT"],
				expect.any(Date),
				expect.anything()
			);
		});
	});

	describe("pages of tickers and candles (ADR-0054)", () => {
		/** `count` rows, one millisecond apart, ids 1..count. */
		const rows = <T extends object>(row: T, count: number) =>
			Array.from({ length: count }, (_, i) => ({
				...row,
				id: i + 1,
				timestamp: new Date(AT.getTime() + i),
			}));

		it("answers limit rows and a cursor when more rows are left", async () => {
			// The repository is asked for limit + 1: it found that many.
			selectTickerBy.symbol.mockResolvedValue(rows(TICKER, 4));

			const { status, body } = await get(
				SCRAPER_API.tickersBySymbol,
				"/ticker/symbols/BTCUSDT?limit=3"
			);

			expect(status).toBe(200);
			expect(selectTickerBy.symbol).toHaveBeenCalledWith(DB, "BTCUSDT", {
				limit: 4,
			});
			expect(body.rows).toHaveLength(3);
			expect(body.rows[0]).not.toHaveProperty("id");
			expect(body.truncated).toBe(true);
			expect(decodeCursor(body.nextCursor)).toEqual({
				timestamp: AT.getTime() + 2,
				id: 3,
			});
		});

		it("resumes after the cursor, within the window", async () => {
			selectTickerBy.symbol.mockResolvedValue(rows(TICKER, 2));
			const cursor = encodeCursor({ timestamp: AT.getTime(), id: 9 });

			const { body } = await get(
				SCRAPER_API.tickersBySymbol,
				`/ticker/symbols/BTCUSDT?limit=2&after=${cursor}&from=2026-10-28&to=2026-10-29`
			);

			expect(selectTickerBy.symbol).toHaveBeenCalledWith(DB, "BTCUSDT", {
				limit: 3,
				after: { timestamp: AT.getTime(), id: 9 },
				from: Date.parse("2026-10-28"),
				to: Date.parse("2026-10-29"),
			});
			expect(body).toMatchObject({ nextCursor: null, truncated: false });
		});

		it.each([
			[
				"a limit past the maximum",
				`limit=${MAX_PAGE_LIMIT + 1}`,
				"query.limit",
			],
			["a cursor it did not make", "after=bm90LWEtY3Vyc29y", "query.after"],
			["a negative bound", "from=1969-12-31", "query.from"],
		])("answers 400 for %s", async (_label, search, field) => {
			const { status, body } = await get(
				SCRAPER_API.candlesBySymbol,
				`/candles/symbols/BTCUSDT?${search}`
			);

			expect(status).toBe(400);
			expect(body.details).toEqual(
				expect.arrayContaining([expect.objectContaining({ field })])
			);
			expect(selectCandlesBy.symbol).not.toHaveBeenCalled();
		});
	});

	it.each([
		[
			"a symbol over 32 characters",
			SCRAPER_API.candlesBySymbol,
			`/candles/symbols/${"A".repeat(40)}`,
		],
		[
			"a symbol with a slash",
			SCRAPER_API.candlesBySymbol,
			"/candles/symbols/A%2FB",
		],
		[
			"an invalid entry of symbols",
			SCRAPER_API.candlesLatest,
			"/candles/latest?symbols=BTCUSDT,bad%20one",
		],
	])("answers 400 for %s", async (_label, route, path) => {
		const { status } = await get(route, path);

		expect(status).toBe(400);
	});

	describe("order book window (ADR-0099)", () => {
		const ask = (search: string) =>
			get(
				SCRAPER_API.orderBooksBySymbol,
				`/order-books/symbols/NOPE?${search}`
			);
		const WINDOW = "from=2026-10-28&to=2026-10-29";
		const BOOK = { ...MARKET, bids: [[1, 2]], asks: [] };

		it("cuts at the limit, keeping the stored order", async () => {
			selectOrderBooks.mockResolvedValue(
				[1, 2, 3].map((ms) => ({ ...BOOK, timestamp: ms }))
			);

			const { body } = await ask(`${WINDOW}&limit=2`);

			expect(selectOrderBooks).toHaveBeenCalledWith(
				DB,
				expect.objectContaining({
					from: Date.parse("2026-10-28"),
					to: Date.parse("2026-10-29"),
					limit: 3,
				})
			);
			expect(body.truncated).toBe(true);
			expect(body.rows.map((row: any) => Date.parse(row.timestamp))).toEqual([
				1, 2,
			]);
		});

		it("answers no row for an unknown symbol or an empty window", async () => {
			selectOrderBooks.mockResolvedValue([]);

			const { body } = await ask(WINDOW);

			expect(body).toEqual({ rows: [], truncated: false });
		});

		it.each([
			"from=2026-10-29&to=2026-10-28",
			"from=2026-10-28",
			`${WINDOW}&limit=${MAX_BOOK_PAGE_LIMIT + 1}`,
		])("answers 400 for %s", async (search) => {
			const { status } = await ask(search);

			expect(status).toBe(400);
		});
	});

	describe("trade bar window (ADR-0099)", () => {
		const ask = (search: string) =>
			get(
				SCRAPER_API.tradeBarsBySymbol,
				`/trade-bars/symbols/BTCUSDT?${search}`
			);
		const WINDOW = "from=2026-10-28&to=2026-10-29";
		const BAR = {
			...MARKET,
			tradeCount: 2,
			volume: 3,
			buyVolume: 1,
			maxTradeQuantity: 2,
		};

		it("cuts at the limit, keeping the stored order", async () => {
			selectTradeBars.mockResolvedValue(
				[1, 2, 3].map((ms) => ({ ...BAR, timestamp: ms }))
			);

			const { body } = await ask(`${WINDOW}&limit=2`);

			expect(selectTradeBars).toHaveBeenCalledWith(
				DB,
				expect.objectContaining({ symbol: "BTCUSDT", limit: 3 })
			);
			expect(body.truncated).toBe(true);
			expect(body.rows).toEqual([
				{ ...BAR, timestamp: new Date(1).toISOString() },
				{ ...BAR, timestamp: new Date(2).toISOString() },
			]);
		});

		it("answers 400 for a window ending before it starts", async () => {
			const { status } = await ask("from=2026-10-29&to=2026-10-28");

			expect(status).toBe(400);
		});
	});

	describe("signals of an asset (ADR-0036)", () => {
		const SIGNAL = {
			id: "b".repeat(64),
			schemaVersion: 1,
			sourceId: "nws-kansas-wheat-belt",
			dimension: "contextual",
			assetId: null,
			sector: "agriculture",
			area: null,
			observedAt: "2026-11-04T12:40:00.000Z",
			ingestedAt: "2026-11-04T13:00:00.000Z",
			confidenceScore: 0.8,
			payload: {
				metric: "temperature",
				value: 4,
				unit: "wmoUnit:degC",
				location: { latitude: 38.07, longitude: -97.87, name: "KHUT" },
				details: { qualityControl: "V" },
			},
		};
		const WINDOW = "from=2026-11-04&to=2026-11-05T00:00:00Z";

		it("answers the asset with its own and its sector signals of its dimensions in the window", async () => {
			findForAsset.mockResolvedValue([SIGNAL]);

			const { status, body } = await get(
				SCRAPER_API.assetSignals,
				`/signals/assets/WHEAT?${WINDOW}`
			);

			expect(status).toBe(200);
			expect(body).toMatchObject({
				asset: { id: "WHEAT", sector: "agriculture" },
				signals: [SIGNAL],
				truncated: false,
			});
			expect(findForAsset).toHaveBeenCalledWith({
				assetId: "WHEAT",
				sector: "agriculture",
				areas: ["US"],
				dimensions: ["market", "contextual", "macro"],
				from: Date.parse("2026-11-04"),
				to: Date.parse("2026-11-05T00:00:00Z"),
				limit: MAX_SIGNALS_PER_ANSWER + 1,
			});
		});

		/** The signals of an asset over WINDOW, `search` appended. */
		const ask = (asset = "WHEAT", search = "") =>
			get(
				SCRAPER_API.assetSignals,
				`/signals/assets/${asset}?${WINDOW}${search}`
			);

		beforeEach(() => {
			findForAsset.mockResolvedValue([]);
		});

		it("says truncated when the window holds more than one answer", async () => {
			findForAsset.mockResolvedValue(
				new Array(MAX_SIGNALS_PER_ANSWER + 1).fill(SIGNAL)
			);

			const { body } = await ask();

			expect(body.signals).toHaveLength(MAX_SIGNALS_PER_ANSWER);
			expect(body.truncated).toBe(true);
		});

		it.each([
			["an unknown dimension", "WHEAT", "&dimension=astrology", 400],
			["an asset id the schema refuses", "btc", "", 400],
			["an asset the registry does not know", "DOGE", "", 404],
		])("refuses %s", async (_label, asset, search, expected) => {
			const { status } = await ask(asset, search);

			expect(status).toBe(expected);
			expect(findForAsset).not.toHaveBeenCalled();
		});

		it("lists the assets and the sources without key variables", async () => {
			const sources = await get(SCRAPER_API.sources, "/signals/sources");
			const assets = await get(SCRAPER_API.assets, "/signals/assets");

			expect(assets.body.assets.map((a: any) => a.id)).toContain("WHEAT");
			expect(sources.body.sources[0]).toHaveProperty("termsUrl");
			// The shipped registry holds keyed sources (SIGNAL_KEY_FRED...).
			expect(JSON.stringify(sources.body)).not.toContain("SIGNAL_KEY_");
		});
	});
});
