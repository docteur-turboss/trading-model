import { CandleInterval } from "@trading-model/contracts/market-data.types";
import {
	DataSource,
	type TradingSymbol,
} from "@trading-model/primitives/primitives";
import {
	type QuarantineStore,
	SourceQuarantine,
} from "../../../application/source-quarantine";
import type {
	MarketDataSnapshot,
	SnapshotRequest,
} from "../../../domain/market-data-snapshot";
import type { MarketDataSourcePort } from "../../../domain/ports/market-data-source.port";
import { retryAfterMs } from "../../../domain/retry-after";
import type { BinanceClient } from "./binance.client";
import {
	banOf,
	buildResponse,
	fetchAllRawData,
	fetchTickerBatch,
	type TickerBatch,
} from "./binance-data-fetcher";

const BAN_BACKOFF_BASE_MS = 5 * 60_000;
const QUARANTINED =
	"Binance quarantined after a 429/418/403/451: no call until the deadline";

/**
 * Binance public REST API (no account, no key: ADR-0026). A 429, 418, 403 or 451
 * quarantines it at once: no call until the deadline (`Retry-After` or a
 * doubling backoff), since each call during a ban extends it.
 */
export class BinanceMarketDataSource implements MarketDataSourcePort {
	readonly id = DataSource.Binance;
	private _tickers?: TickerBatch;
	private readonly _client: BinanceClient;
	/** End of the last persisted trade window per symbol (shortcut: in memory, a restart falls back to the fixed span; the lag is bounded by 10 pages per cycle). */
	private readonly _tradesDone = new Map<TradingSymbol, number>();
	private readonly _tradesRead = new Map<TradingSymbol, number>();

	constructor(
		client: BinanceClient,
		store?: QuarantineStore,
		private readonly _quarantine = new SourceQuarantine(
			BAN_BACKOFF_BASE_MS,
			1,
			undefined,
			store
		)
	) {
		this._client = {
			getOrderBook: this._guard(client.getOrderBook),
			getCandlestickData: this._guard(client.getCandlestickData),
			getAggTrades: this._guard(client.getAggTrades),
			get24hrTickerStats: this._guard(client.get24hrTickerStats),
		};
	}

	/** Every request checks the quarantine, and a ban opens it at once: the calls of the other symbols still to send stop. */
	private _guard<Args extends unknown[], Result>(
		call: (...args: Args) => Promise<Result>
	): (...args: Args) => Promise<Result> {
		return async (...args) => {
			if (this._quarantine.isOpen(this.id)) {
				throw new Error(QUARANTINED);
			}
			try {
				return await call(...args);
			} catch (error) {
				const ban = banOf(error);
				if (ban) {
					this._quarantine.fail(
						this.id,
						retryAfterMs(ban.retryAfter, Date.now())
					);
				}
				throw error;
			}
		};
	}

	/** Reads back a ban recorded before a restart. */
	restore(): Promise<void> {
		return this._quarantine.restore();
	}

	beginCycle(symbols: TradingSymbol[], signal?: AbortSignal): void {
		this._tickers = this._quarantine.isOpen(this.id)
			? undefined
			: fetchTickerBatch(this._client, symbols, signal);
	}

	/** The snapshot of `symbol` is stored: the next trade window starts where its window ended. */
	confirm(symbol: TradingSymbol): void {
		const read = this._tradesRead.get(symbol);
		if (read !== undefined) {
			this._tradesDone.set(symbol, read);
		}
	}

	async fetchSnapshot(request: SnapshotRequest): Promise<MarketDataSnapshot> {
		if (this._quarantine.isOpen(this.id)) {
			throw new Error(QUARANTINED);
		}
		const rawData = await fetchAllRawData(
			this._client,
			request,
			this._tickers,
			this._tradesDone.get(request.symbol)
		);
		if (rawData.tradeBars) {
			this._tradesRead.set(request.symbol, rawData.tradeBars.to);
		} else {
			this._tradesRead.delete(request.symbol);
		}
		this._quarantine.clear(this.id);
		return buildResponse(
			{
				symbol: request.symbol,
				interval: request.interval ?? CandleInterval.Min1,
			},
			rawData,
			request.referenceClose
		);
	}
}
