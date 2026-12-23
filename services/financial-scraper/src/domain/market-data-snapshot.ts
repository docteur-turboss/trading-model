import type { CandleInterval } from "@trading-model/contracts/market-data.types";
import type {
	DataSource,
	Limit,
	TradingSymbol,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";
import type {
	CandleData,
	OrderBookData,
	TickerData,
	TradeBarData,
} from "./market-data.types";

/** What a scrape cycle asks a market data source for one symbol. */
export interface SnapshotRequest {
	symbol: TradingSymbol;
	interval?: CandleInterval;
	candleLimit?: Limit;
	/** Open time of the first candle to fetch; absent fetches the latest ones. */
	candleStartTime?: UnixTimestamp;
	/** Last stored close of the series, reference of the price jump filter. */
	referenceClose?: number;
	orderBookLimit?: Limit;
	/** Fires when the cycle must stop: in-flight requests are cancelled and not retried. */
	signal?: AbortSignal;
}

/**
 * Normalized market data fetched for one symbol during a scrape cycle,
 * whatever the source. Candles hold closed candles only. A part the source
 * failed to fetch is absent: the others are still persisted.
 */
export interface MarketDataSnapshot {
	orderBook?: OrderBookData;
	candles?: CandleData[];
	ticker24h?: TickerData[];
	/** Closed minutes with at least one trade. */
	tradeBars?: TradeBarData[];
	/** Open time of the first candle dropped for a price jump: the next fetch resumes there. */
	heldFrom?: UnixTimestamp;
	fetchedAt: number;
}

export type SnapshotPart = Exclude<
	keyof MarketDataSnapshot,
	"fetchedAt" | "heldFrom"
>;

export interface CandleSeries {
	source: DataSource;
	symbol: TradingSymbol;
	interval: CandleInterval;
}

export interface LastCandle {
	openTime: UnixTimestamp;
	close: number;
}
