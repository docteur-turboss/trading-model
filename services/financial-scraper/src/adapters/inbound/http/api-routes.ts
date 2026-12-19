import {
	Candle,
	CandlesLatest,
	DATE_TIME,
	keysetPage,
	MARKET,
	OrderBook,
	TradeBar,
	windowPage,
} from "@trading-model/contracts/http-reads";
import {
	CandleInterval,
	SourceType,
} from "@trading-model/contracts/market-data.types";
import { brand } from "@trading-model/contracts/wire/brand";
import {
	Asset,
	AssetId,
	AssetSignalsResponse,
	Dimension,
} from "@trading-model/contracts/wire/signals";
import {
	TradingSymbol,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";
import {
	defineRoute,
	ErrorResponse,
} from "@trading-model/runtime-http/api-route/api-route";
import { z } from "zod";
import {
	type MarketDataPage,
	SYMBOL_PATTERN,
} from "../../../domain/market-data.types";
import { Source } from "../../../domain/signals";

/**
 * HTTP API of financial-scraper (ADR-0021): market data and signal queries. Each entry
 * mounts its route (`routes.ts`), validates its parameters and documents it
 * in the OpenAPI.
 */

/** Symbols are stored in a `VARCHAR(32)`; same pattern as `SYMBOLS_TO_TRACK`. */
const SYMBOL = z.string().max(32).regex(SYMBOL_PATTERN);

const BY_SYMBOL = z.object({
	symbol: SYMBOL.transform(brand<string, TradingSymbol>(TradingSymbol.of)),
});

const ISO_DATE_MS = z
	.union([z.iso.datetime({ offset: true }), z.iso.date()])
	.transform((value) => Date.parse(value))
	.refine((ms) => ms >= 0, "must not be before 1970");

const AT_DATE = z.object({
	timestamp: ISO_DATE_MS.transform(brand(UnixTimestamp.of)),
});

/** Rows of a market data page by default and at most (ADR-0054). */
const DEFAULT_PAGE_LIMIT = 500;
export const MAX_PAGE_LIMIT = 5000;

const LIMIT = z.coerce
	.number()
	.int()
	.min(1)
	.max(MAX_PAGE_LIMIT)
	.default(DEFAULT_PAGE_LIMIT);

export type PageKey = NonNullable<MarketDataPage["after"]>;

/** Opaque to clients: base64url of `<timestamp ms>.<id>`. */
export function encodeCursor(key: PageKey): string {
	return Buffer.from(`${key.timestamp}.${key.id}`).toString("base64url");
}

export function decodeCursor(cursor: string): PageKey | undefined {
	const match = /^(\d{1,15})\.(\d{1,15})$/.exec(
		Buffer.from(cursor, "base64url").toString()
	);
	return match
		? { timestamp: Number(match[1]), id: Number(match[2]) }
		: undefined;
}

const CURSOR = z.string().transform((cursor, ctx) => {
	const key = decodeCursor(cursor);
	if (!key) {
		ctx.addIssue({ code: "custom", message: "Invalid cursor" });
		return z.NEVER;
	}
	return key;
});

const FROM_BEFORE_TO: [
	(window: { from?: number; to?: number }) => boolean,
	{ message: string; path: string[] },
] = [
	(window) =>
		window.from === undefined ||
		window.to === undefined ||
		window.from < window.to,
	{ message: "from must be before to", path: ["to"] },
];

/** A snapshot is 5-6 KB (ADR-0053): 5000 would pass the 16 MB a client reads. */
export const MAX_BOOK_PAGE_LIMIT = 1000;

/** Tickers, candles: keyset pages, optionally within [from, to). */
const PAGE_QUERY = z
	.object({
		limit: LIMIT,
		/** `nextCursor` of the previous page. */
		after: CURSOR.optional(),
		from: ISO_DATE_MS.optional(),
		to: ISO_DATE_MS.optional(),
	})
	.refine(...FROM_BEFORE_TO);

/** Most signals one answer holds; past it the answer says `truncated`. */
export const MAX_SIGNALS_PER_ANSWER = 5000;

const Ticker = z.object({
	...MARKET,
	open: z.number(),
	high: z.number(),
	low: z.number(),
	last: z.number(),
	volume: z.number(),
	timestamp: DATE_TIME,
	closeTimestamp: DATE_TIME,
});

function query<
	const Path extends string,
	Params extends z.ZodType,
	Item extends z.ZodType,
>(path: Path, summary: string, params: Params, item: Item) {
	return defineRoute({
		method: "GET",
		path,
		summary,
		params,
		query: PAGE_QUERY,
		responses: {
			200: keysetPage(item),
			400: ErrorResponse,
		},
	});
}

function window<
	const Path extends string,
	Limit extends z.ZodType,
	Item extends z.ZodType,
>(path: Path, summary: string, limit: Limit, item: Item) {
	return defineRoute({
		method: "GET",
		path,
		summary,
		params: BY_SYMBOL,
		query: z
			.object({ from: ISO_DATE_MS, to: ISO_DATE_MS, limit })
			.refine(...FROM_BEFORE_TO),
		responses: {
			200: windowPage(item),
			400: ErrorResponse,
		},
	});
}

export const SCRAPER_API = {
	tickersBySymbol: query(
		"/v2/ticker/symbols/:symbol",
		"24h tickers of a symbol",
		BY_SYMBOL,
		Ticker
	),
	tickersAt: query(
		"/v2/ticker/timestamp/:timestamp",
		"Latest 24h ticker of each symbol opened at or before this instant",
		AT_DATE,
		Ticker
	),
	candlesBySymbol: query(
		"/v2/candles/symbols/:symbol",
		"Candles of a symbol",
		BY_SYMBOL,
		Candle
	),
	orderBooksBySymbol: window(
		"/v2/order-books/symbols/:symbol",
		"Stored order book snapshots of a symbol taken in [from, to), oldest first",
		LIMIT.pipe(z.number().max(MAX_BOOK_PAGE_LIMIT)),
		OrderBook
	),
	tradeBarsBySymbol: window(
		"/v2/trade-bars/symbols/:symbol",
		"Per-minute trade aggregates of a symbol opened in [from, to), oldest first",
		LIMIT,
		TradeBar
	),
	candlesLatest: defineRoute({
		method: "GET",
		path: "/v2/candles/latest",
		summary:
			"Newest closed candle of each listed symbol, opened within the last hour or 3 bars of `interval`; any source or interval unless filtered",
		query: z.object({
			symbols: z
				.string()
				.transform((list) => list.split(",").filter(Boolean))
				.pipe(z.array(SYMBOL).min(1).max(100)),
			source: z.enum(SourceType.values()).optional(),
			interval: z.enum(CandleInterval.values()).optional(),
		}),
		responses: {
			200: CandlesLatest,
			400: ErrorResponse,
		},
	}),
	assetSignals: defineRoute({
		method: "GET",
		path: "/v2/signals/assets/:assetId",
		summary:
			"Signals of an asset, of its sector and of its areas, every dimension, observed in [from, to)",
		params: z.object({ assetId: AssetId }),
		query: z
			.object({
				from: ISO_DATE_MS,
				to: ISO_DATE_MS,
				/** Filters, applied in SQL; without them, everything. */
				dimension: Dimension.optional(),
				metric: z.string().min(1).optional(),
				sourceId: z.string().min(1).optional(),
				/** `id` of the last signal read at `from`: the next page starts after it. */
				afterId: z.string().min(1).optional(),
			})
			.refine(...FROM_BEFORE_TO),
		responses: {
			200: AssetSignalsResponse,
			400: ErrorResponse,
			404: ErrorResponse,
		},
	}),
	assets: defineRoute({
		method: "GET",
		path: "/v2/signals/assets",
		summary: "Assets of the signal registry",
		responses: { 200: z.object({ assets: z.array(Asset) }) },
	}),
	sources: defineRoute({
		method: "GET",
		path: "/v2/signals/sources",
		summary: "Sources of the signal registry, with their terms of use",
		responses: {
			200: z.object({
				sources: z.array(
					z.object({
						id: Source.shape.id,
						covers: Source.shape.covers,
						schedule: z.string(),
						reliabilityScore: z.number(),
						terms: z.string(),
						termsUrl: z.string(),
						attribution: z.string().optional(),
					})
				),
			}),
		},
	}),
} as const;
