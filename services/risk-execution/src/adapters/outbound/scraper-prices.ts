import {
	CandleInterval,
	SourceType,
} from "@trading-model/contracts/market-data.types";
import {
	DurationMs,
	ServiceId,
	URLString,
} from "@trading-model/primitives/primitives";
import { HostPort } from "@trading-model/primitives/service-identity";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import type { TlsPaths } from "@trading-model/runtime-http/config/tls-paths";
import { HttpClient } from "@trading-model/runtime-http/http-client";
import { z } from "zod";
import { HARD_CEILINGS } from "../../domain/limits";
import type { MarketPrice, PricePort } from "../../domain/ports";

/**
 * Two attempts of 2 s plus one backoff (≤ 240 ms): ≤ 4.24 s, under the 5 s
 * default `submitTimeoutMs` that bounds the call. The client defaults
 * (10 s × 4 attempts) let the deadline fire first, with no retry ever useful.
 */
const PRICE_TIMEOUT_MS = DurationMs.of(2_000);
const PRICE_RETRY_COUNT = 1;

/** The source the models train on (the manifest carries none; Binance is the only candle source). */
const MODEL_SOURCE = SourceType.Binance;

const Row = z.object({
	close: z.number().positive(),
	closeTimestamp: z.iso.datetime(),
});
const Page = z.object({ rows: z.array(Row.extend({ symbol: z.string() })) });

/**
 * Last closed candle of each symbol from financial-scraper
 * (`GET /v2/candles/latest`, one call for all symbols, ADR-0064 §7): its close
 * is the price, its close time the age. A candle closed before the longest
 * halt threshold is dropped: an older price is stale anyway.
 */
export class ScraperPrices implements PricePort {
	private readonly _http: HttpClient;

	constructor(
		tls: TlsPaths,
		private readonly _find: (name: ServiceInstanceName) => Promise<HostPort>,
		private readonly _now: () => number = Date.now
	) {
		this._http = HttpClient.createWithTls(tls);
	}

	async latest(
		symbols: readonly string[],
		barMs?: number
	): Promise<Record<string, MarketPrice>> {
		const target = await this._find(
			ServiceInstanceName.FinancialScraperService
		);
		const prices: Record<string, MarketPrice> = {};
		if (symbols.length === 0) {
			return prices;
		}
		const address = HostPort.toAddress(target);
		const options = {
			serviceName: ServiceId.of("financial-scraper"),
			timeoutMs: PRICE_TIMEOUT_MS,
			retryCount: PRICE_RETRY_COUNT,
		};
		const now = this._now();
		// The model's bar (1m, 1d...) filters the read; an unknown length reads any bar.
		const interval = CandleInterval.values().find(
			(value) => CandleInterval.toMs(value) === barMs
		);
		const oldest =
			now - (interval ? 2 * (barMs as number) : HARD_CEILINGS.haltAgeMs);
		const keep = (symbol: string, close: number, closeTimestamp: string) => {
			const at = Date.parse(closeTimestamp);
			// A candle still open has a close time in the future: not a price yet.
			if (at >= oldest && at <= now && at > (prices[symbol]?.at ?? 0)) {
				prices[symbol] = { price: close, at };
			}
		};
		const page = await this._http.get(
			URLString.of(
				`https://${address}/v2/candles/latest?symbols=${encodeURIComponent(symbols.join(","))}&source=${MODEL_SOURCE}${interval ? `&interval=${interval}` : ""}`
			),
			options,
			Page
		);
		for (const row of page?.rows ?? []) {
			keep(row.symbol, row.close, row.closeTimestamp);
		}
		return prices;
	}
}
