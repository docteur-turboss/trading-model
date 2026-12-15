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
import {
	type MarketRecords,
	type RecordSummary,
	summarizeBook,
	summarizeTradeBar,
} from "../features/market-groups";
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

const TradeBarPage = z.object({
	rows: z.array(
		z.object({
			timestamp: z.iso.datetime().transform((value) => Date.parse(value)),
			tradeCount: z.number(),
			volume: z.number(),
			buyVolume: z.number(),
			maxTradeQuantity: z.number(),
		})
	),
	truncated: z.boolean(),
});

/** Trades of one closed minute: `timestamp` its open time in ms, base asset quantities, `buyVolume` the taker buys. */
export type TradeBar = z.infer<typeof TradeBarPage>["rows"][number];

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

	/** Stored order books taken in [from, to), oldest first, each summarised as its page is read (ADR-0099). */
	orderBooks(
		symbol: string,
		from: number,
		to: number,
		signal?: AbortSignal
	): Promise<RecordSummary[]> {
		return this._window(
			`/v2/order-books/symbols/${symbol}`,
			BOOK_PAGE_LIMIT,
			BookPage,
			summarizeBook,
			from,
			to,
			signal
		);
	}

	/** What the `order-book` and `trades` groups read in [from, to) (ADR-0099). */
	async marketRecords(
		symbol: string,
		from: number,
		to: number,
		signal?: AbortSignal
	): Promise<MarketRecords> {
		const [books, bars] = await Promise.all([
			this.orderBooks(symbol, from, to, signal),
			this.tradeBars(symbol, from, to, signal),
		]);
		return { books, trades: bars.map(summarizeTradeBar) };
	}

	/** Per-minute trade aggregates opened in [from, to), oldest first; a minute without trade has no row (ADR-0099). */
	tradeBars(
		symbol: string,
		from: number,
		to: number,
		signal?: AbortSignal
	): Promise<TradeBar[]> {
		return this._window(
			`/v2/trade-bars/symbols/${symbol}`,
			PAGE_LIMIT,
			TradeBarPage,
			(row) => row,
			from,
			to,
			signal
		);
	}

	/** Every row of a `[from, to)` route, page after page while `truncated`, mapped as its page is read. */
	private async _window<Row extends { timestamp: number }, Out>(
		path: string,
		limit: number,
		schema: z.ZodType<{ rows: Row[]; truncated: boolean }>,
		map: (row: Row) => Out,
		from: number,
		to: number,
		signal?: AbortSignal
	): Promise<Out[]> {
		const rows: Out[] = [];
		let start = from;
		while (start < to) {
			const page = await this._http.get(
				serviceUrl(
					ServiceInstanceName.FinancialScraperService,
					`${path}?from=${new Date(start).toISOString()}&to=${new Date(to).toISOString()}&limit=${limit}`
				),
				{ serviceName: ServiceId.of("financial-scraper"), signal },
				schema
			);
			if (!page) {
				throw new Error(`Empty page of ${path}`);
			}
			rows.push(...page.rows.map((row) => map(row)));
			const last: Row | undefined = page.rows[page.rows.length - 1];
			if (!(page.truncated && last)) {
				break;
			}
			start = last.timestamp + 1;
		}
		return rows;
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
