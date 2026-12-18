import { z } from "zod";
import { POSITION_EPSILON } from "./order-intent";

/** Response schemas of the inter-service reads on the critical path (ADR-0016): the producer documents them, the consumers parse with them or extend them. */

/** MySQL `DATETIME` columns, serialized by `Date#toJSON`. */
export const DATE_TIME = z.iso.datetime();

export const MARKET = {
	symbol: z.string(),
	market: z.string(),
	source: z.string(),
};

/** financial-scraper `GET /v2/candles/symbols/:symbol` row. */
export const Candle = z.object({
	...MARKET,
	interval: z.string(),
	open: z.number(),
	high: z.number(),
	low: z.number(),
	close: z.number(),
	volume: z.number(),
	/** Absent when the source does not report it. */
	trades: z.number().int().optional(),
	timestamp: DATE_TIME,
	closeTimestamp: DATE_TIME,
});

/** financial-scraper `GET /v2/order-books/symbols/:symbol` row. */
export const OrderBook = z.object({
	...MARKET,
	timestamp: DATE_TIME,
	/** `[price, quantity]` pairs, best level first. */
	bids: z.array(z.tuple([z.number(), z.number()])),
	asks: z.array(z.tuple([z.number(), z.number()])),
});

/** financial-scraper `GET /v2/trade-bars/symbols/:symbol` row. */
export const TradeBar = z.object({
	...MARKET,
	/** Minute open time. */
	timestamp: DATE_TIME,
	tradeCount: z.number(),
	/** Base asset quantities; `buyVolume` is the taker buys. */
	volume: z.number(),
	buyVolume: z.number(),
	maxTradeQuantity: z.number(),
});

/** Keyset page of the `query` routes (`rows` oldest first, then by insertion order). */
export const keysetPage = <Item extends z.ZodType>(item: Item) =>
	z.object({
		rows: z.array(item),
		/** Pass as `after` for the next page; null on the last page. */
		nextCursor: z.string().nullable(),
		/** Rows are left past this page: `nextCursor !== null`. */
		truncated: z.boolean(),
	});

/** Page of the `[from, to)` routes: when `truncated`, ask again from 1 ms after the last row. */
export const windowPage = <Item extends z.ZodType>(item: Item) =>
	z.object({ rows: z.array(item), truncated: z.boolean() });

/** financial-scraper `GET /v2/candles/latest`. */
export const CandlesLatest = z.object({
	rows: z.array(
		z.object({
			symbol: z.string(),
			close: z.number().positive(),
			closeTimestamp: DATE_TIME,
		})
	),
});

/** risk-execution `GET /positions/:symbol`; open quantities default to 0: a risk-execution of the previous release does not send them. */
export const PositionRead = z.object({
	symbol: z.string(),
	quantity: z.number().min(-POSITION_EPSILON),
	openBuy: z.number().default(0),
	openSell: z.number().default(0),
});

/** Snapshot entries of `contracts:check`, keyed `<route>`. */
export const HTTP_READ_SCHEMAS = {
	"GET /v2/candles/symbols/:symbol": keysetPage(Candle),
	"GET /v2/order-books/symbols/:symbol": windowPage(OrderBook),
	"GET /v2/trade-bars/symbols/:symbol": windowPage(TradeBar),
	"GET /v2/candles/latest": CandlesLatest,
	"GET /positions/:symbol": PositionRead,
} as const;
