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
	BinanceDepthResponse,
	RawBinanceCandlestick,
} from "./binance.api";
import type { BinanceClient } from "./binance.client";
import { normalizeCandles } from "./normalizers/candles";
import { normalizeOrderBook } from "./normalizers/order-book";
import { normalizeTicker24h } from "./normalizers/ticker";

/** Raw answer of each Binance endpoint; absent when that request failed. */
interface RawBinanceData {
	orderBook?: BinanceDepthResponse;
	candles?: RawBinanceCandlestick[];
	ticker24h?: Binance24hrTickerStats[];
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
 * failed, with the first error (a ban wins over the others). `onBan` is called
 * on a ban from any endpoint, so a partial snapshot still opens the quarantine.
 */
export async function fetchAllRawData(
	client: BinanceClient,
	opts: SnapshotRequest,
	tickers?: TickerBatch,
	onBan?: (ban: NonNullable<ReturnType<typeof banOf>>) => void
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

	// A 418/451 on any endpoint, even with the others answered, must stop the next cycle.
	const ban = errors.map(banOf).find(Boolean);
	if (ban) {
		onBan?.(ban);
	}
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
	const { orderBook, candles, ticker24h } = raw;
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
		fetchedAt,
	};
}
