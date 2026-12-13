import type { CandleData } from "@trading-model/contracts/market-data.types";
import { ServiceId, TradingSymbol } from "@trading-model/primitives/primitives";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import type { TlsPaths } from "@trading-model/runtime-http/config/tls-paths";
import {
	HttpClient,
	serviceUrl,
} from "@trading-model/runtime-http/http-client";
import { z } from "zod";
import { DAY_MS } from "../features/feature-builder";
import { fetchMinuteCandles } from "../signals/candle-pages";
import { ScraperSignalHistory } from "../signals/scraper-signal-history";
import { SignalBarHistory } from "../signals/signal-bar-history";

const PAGE_LIMIT = 5000;
/** A snapshot is 5-6 KB (ADR-0053): smaller pages than candles. */
const BOOK_PAGE_LIMIT = 1000;

const LEVELS = z.array(z.tuple([z.number(), z.number()]));
const BookPage = z.object({
	rows: z.array(
		z.object({
			timestamp: z.iso.datetime().transform((value) => Date.parse(value)),
			bids: LEVELS,
			asks: LEVELS,
		})
	),
	truncated: z.boolean(),
});

/** Stored snapshot: `timestamp` in ms, `[price, quantity]` pairs, best first. */
export type OrderBookSnapshot = z.infer<typeof BookPage>["rows"][number];

/**
 * Reads one-minute candles through financial-scraper's keyset-paged route
 * `GET /v2/candles/symbols/:symbol` (ADR-0044, ADR-0054), and daily bars
 * rebuilt from the signals (ADR-0083), as the trainer does.
 */
export class ScraperClient {
	private readonly _http: HttpClient;
	private readonly _daily: SignalBarHistory;

	constructor(tls: TlsPaths) {
		this._http = HttpClient.createWithTls(tls);
		// No asset-type map: every asset reads as equity (market label only, no effect on replay).
		this._daily = new SignalBarHistory(
			new ScraperSignalHistory(tls),
			new Map()
		);
	}

	/** Stored order books taken in [from, to), oldest first (ADR-0099). */
	async orderBooks(
		symbol: string,
		from: number,
		to: number,
		signal?: AbortSignal
	): Promise<OrderBookSnapshot[]> {
		const books: OrderBookSnapshot[] = [];
		let start: number | undefined = from;
		while (start !== undefined && start < to) {
			const page: z.infer<typeof BookPage> | undefined = await this._http.get(
				serviceUrl(
					ServiceInstanceName.FinancialScraperService,
					`/v2/order-books/symbols/${symbol}?from=${new Date(start).toISOString()}&to=${new Date(to).toISOString()}&limit=${BOOK_PAGE_LIMIT}`
				),
				{ serviceName: ServiceId.of("financial-scraper"), signal },
				BookPage
			);
			if (!page) {
				throw new Error(`Empty order book page for ${symbol}`);
			}
			books.push(...page.rows);
			const last: OrderBookSnapshot | undefined =
				page.rows[page.rows.length - 1];
			start = page.truncated && last ? last.timestamp + 1 : undefined;
		}
		return books;
	}

	/** Bars opened in [from, to), one per open time, oldest first. */
	async candles(
		symbol: string,
		from: number,
		to: number,
		intervalMs: number,
		signal?: AbortSignal
	): Promise<CandleData[]> {
		signal?.throwIfAborted();
		if (intervalMs === DAY_MS) {
			// The history ends at `to`; its size only has to reach back to `from`.
			const bars = await this._daily.loadWindow(
				TradingSymbol.of(symbol),
				to,
				Math.ceil((to - from) / DAY_MS) + 1
			);
			// shortcut: SignalBarHistory takes no signal, so a slow read is only caught after it returns.
			signal?.throwIfAborted();
			return bars.filter((bar) => bar.timestamp >= from);
		}
		const base = serviceUrl(
			ServiceInstanceName.FinancialScraperService,
			`/v2/candles/symbols/${symbol}?from=${new Date(from).toISOString()}&to=${new Date(to).toISOString()}&limit=${PAGE_LIMIT}`
		);
		return fetchMinuteCandles(this._http, base, symbol, signal);
	}
}
