import type { CandleData } from "@trading-model/contracts/market-data.types";
import { TradingSymbol } from "@trading-model/primitives/primitives";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import type { TlsPaths } from "@trading-model/runtime-http/config/tls-paths";
import {
	HttpClient,
	serviceUrl,
} from "@trading-model/runtime-http/http-client";
import { DAY_MS } from "../features/feature-builder";
import { fetchMinuteCandles } from "../signals/candle-pages";
import { ScraperSignalHistory } from "../signals/scraper-signal-history";
import { SignalBarHistory } from "../signals/signal-bar-history";

const PAGE_LIMIT = 5000;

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
