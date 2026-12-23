import type { SymbolInterval } from "@trading-model/contracts/candlestick-query";
import { normalizeError } from "@trading-model/contracts/errors";
import { CandleInterval } from "@trading-model/contracts/market-data.types";
import {
	type Limit,
	PositiveInt,
	type TradingSymbol,
} from "@trading-model/primitives/primitives";
import { logger } from "@trading-model/runtime-http/logger";
import type { AxiosError } from "axios";
import {
	CANDLES_REJECTED_TOTAL,
	SNAPSHOT_PARTS_FAILED_TOTAL,
} from "../../../config/metrics";
import type {
	MarketDataSnapshot,
	SnapshotPart,
	SnapshotRequest,
} from "../../../domain/market-data-snapshot";
import { dropPriceJumps } from "../../../domain/price-jump";
import type {
	Binance24hrTickerStats,
	BinanceAggTrade,
	BinanceDepthResponse,
	RawBinanceCandlestick,
} from "./binance.api";
import type { BinanceClient } from "./binance.client";
import { normalizeCandles } from "./normalizers/candles";
import { normalizeOrderBook } from "./normalizers/order-book";
import { normalizeTicker24h } from "./normalizers/ticker";
import {
	MINUTE_MS,
	normalizeTradeBars,
	type RawTradeWindow,
} from "./normalizers/trades";

/** Raw answer of each Binance endpoint; absent when that request failed. */
interface RawBinanceData {
	orderBook?: BinanceDepthResponse;
	candles?: RawBinanceCandlestick[];
	ticker24h?: Binance24hrTickerStats[];
	tradeBars?: RawTradeWindow;
}

/** HTTP status and `Retry-After` of a 429 (weight limit), 418 (IP ban), 403 (WAF block) or 451 (restricted location) error, else undefined: each further call extends a ban. */
export function banOf(
	error: unknown
): { status: number; retryAfter?: string } | undefined {
	const response = (error as AxiosError | undefined)?.response;
	return response && [429, 418, 403, 451].includes(response.status)
		? { status: response.status, retryAfter: response.headers?.["retry-after"] }
		: undefined;
}

/** Pod clock may run ahead of Binance's: a still-open candle must not pass for closed (the cursor never goes back). */
const CLOSE_MARGIN_MS = 2000;

/**
 * Closed minutes whose trades each cycle aggregates again (idempotent
 * upsert): a missed cycle leaves no gap as long as the next one runs within
 * this window. History is never backfilled.
 */
export const TRADE_WINDOW_MINUTES = 3;
const AGG_TRADES_LIMIT = 1000;
/** Weight 4 each: at most 40 per symbol and cycle. */
export const MAX_AGG_TRADE_PAGES = 10;
/** End of the last trade window per symbol; in memory (shortcut: a restart falls back to the fixed span, a backlog grows the next window without bound while trades outpace the page cap). */
const TRADE_WINDOW_RESUME = new Map<TradingSymbol, number>();

/**
 * The aggregate trades of the last closed minutes. Past the page cap, the
 * window ends at the minute of the last trade read, so no stored bar misses a
 * trade. `resumeFrom` (the `to` of the previous window) starts the window
 * earlier than the fixed span when that cycle was cut, so a busy minute is
 * read by a later cycle instead of leaving the window.
 */
export async function fetchTradeWindow(
	client: BinanceClient,
	symbol: TradingSymbol,
	now: number,
	signal?: AbortSignal,
	resumeFrom = Number.POSITIVE_INFINITY
): Promise<RawTradeWindow> {
	const to = Math.floor((now - CLOSE_MARGIN_MS) / MINUTE_MS) * MINUTE_MS;
	const from = Math.min(to - TRADE_WINDOW_MINUTES * MINUTE_MS, resumeFrom);
	const trades: BinanceAggTrade[] = [];
	let page = await client.getAggTrades(
		{ symbol, startTime: from, endTime: to - 1, limit: AGG_TRADES_LIMIT },
		signal
	);
	for (let pages = 1; ; pages++) {
		trades.push(...page);
		const last = page.at(-1);
		if (!last || page.length < AGG_TRADES_LIMIT || last.T >= to - 1) {
			return { trades, from, to };
		}
		if (pages === MAX_AGG_TRADE_PAGES) {
			return {
				trades,
				from,
				to: Math.floor(last.T / MINUTE_MS) * MINUTE_MS,
			};
		}
		page = await client.getAggTrades(
			{ symbol, fromId: last.a + 1, limit: AGG_TRADES_LIMIT },
			signal
		);
	}
}

/** One ticker request for the whole cycle, shared by its symbols. */
export type TickerBatch = Promise<Binance24hrTickerStats[]>;

/** Starts the ticker request of a cycle; over 100 symbols asks for all (Binance caps `symbols` at 100). */
export function fetchTickerBatch(
	client: BinanceClient,
	symbols: TradingSymbol[],
	signal?: AbortSignal
): TickerBatch {
	const list = symbols.length > 100 ? undefined : symbols;
	const batch = client.get24hrTickerStats(list, signal);
	// Each symbol reports the failure; none stays unhandled when no symbol reads it.
	void Promise.allSettled([batch]);
	return batch;
}

/**
 * A failed endpoint only leaves its part out of the snapshot (logged, counted):
 * an order book error must not cost the candles. Rejects when every endpoint
 * failed, with the first error (a ban wins over the others).
 */
export async function fetchAllRawData(
	client: BinanceClient,
	opts: SnapshotRequest,
	tickers?: TickerBatch
): Promise<RawBinanceData> {
	const { symbol, candleLimit, candleStartTime, orderBookLimit, signal } = opts;
	const interval = opts.interval ?? CandleInterval.Min1;
	const requests: Record<SnapshotPart, () => Promise<unknown>> = {
		orderBook: () =>
			client.getOrderBook(
				{
					symbol,
					limit: orderBookLimit ?? PositiveInt.of(100),
				},
				signal
			),
		candles: () =>
			client.getCandlestickData(
				{
					symbol,
					limit: candleLimit ?? (1000 as Limit),
					interval,
					startTime: candleStartTime,
				},
				signal
			),
		ticker24h: async () => {
			if (tickers === undefined) {
				return client.get24hrTickerStats([symbol], signal);
			}
			// Absent from the batch response is that symbol's error.
			const rows = (await tickers).filter((row) => row.symbol === symbol);
			if (rows.length === 0) {
				throw new Error(`${symbol} absent from the ticker response`);
			}
			return rows;
		},
		tradeBars: async () => {
			const window = await fetchTradeWindow(
				client,
				symbol,
				Date.now(),
				signal,
				TRADE_WINDOW_RESUME.get(symbol)
			);
			TRADE_WINDOW_RESUME.set(symbol, window.to);
			return window;
		},
	};

	const keys = Object.keys(requests) as SnapshotPart[];
	const settled = await Promise.allSettled(keys.map((key) => requests[key]()));

	const raw: Record<string, unknown> = {};
	const errors: unknown[] = [];
	settled.forEach((outcome, index) => {
		const part = keys[index] as SnapshotPart;
		if (outcome.status === "fulfilled") {
			raw[part] = outcome.value;
			return;
		}
		errors.push(outcome.reason);
		if (signal?.aborted) {
			return; // cancelled by the stop, not a failed part
		}
		SNAPSHOT_PARTS_FAILED_TOTAL.inc({ part });
		logger.warn("Market data part fetch failed", {
			context: { symbol, part },
			error: normalizeError(outcome.reason),
		});
	});

	if (errors.length === keys.length) {
		throw normalizeError(errors.find(banOf) ?? errors[0]);
	}
	return raw as RawBinanceData;
}

/**
 * Normalizes one part; a payload it cannot read only leaves that part out of
 * the snapshot (logged, counted like a failed fetch), never the whole symbol.
 */
function normalizePart<Part>(
	query: SymbolInterval,
	part: SnapshotPart,
	normalize: () => Part
): Part | undefined {
	try {
		return normalize();
	} catch (error) {
		SNAPSHOT_PARTS_FAILED_TOTAL.inc({ part });
		logger.warn("Market data part normalization failed", {
			context: { symbol: query.symbol, part },
			error: normalizeError(error),
		});
		return undefined;
	}
}

export function buildResponse(
	query: SymbolInterval,
	raw: RawBinanceData,
	referenceClose?: number
): MarketDataSnapshot {
	const fetchedAt = Date.now();
	const { orderBook, candles, ticker24h, tradeBars } = raw;
	return {
		orderBook:
			orderBook &&
			normalizePart(query, "orderBook", () =>
				normalizeOrderBook(query, orderBook)
			),
		// Binance returns the still-open candle last: persisting it would store a
		// partial candle that the next cycle overwrites with other values.
		candles:
			candles &&
			normalizePart(query, "candles", () => {
				const { kept, dropped } = dropPriceJumps(
					normalizeCandles(query, candles).filter(
						(candle) => candle.closeTimestamp + CLOSE_MARGIN_MS < fetchedAt
					),
					referenceClose
				);
				if (dropped.length > 0) {
					CANDLES_REJECTED_TOTAL.inc({ reason: "price_jump" }, dropped.length);
					logger.warn("Candles with a price jump dropped", {
						context: {
							symbol: query.symbol,
							openTimes: dropped.map((candle) => candle.timestamp),
						},
					});
				}
				return kept;
			}),
		ticker24h:
			ticker24h &&
			normalizePart(query, "ticker24h", () => normalizeTicker24h(ticker24h)),
		tradeBars:
			tradeBars &&
			normalizePart(query, "tradeBars", () =>
				normalizeTradeBars(query.symbol, tradeBars)
			),
		fetchedAt,
	};
}
