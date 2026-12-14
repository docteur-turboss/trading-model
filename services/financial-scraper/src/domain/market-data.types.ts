export type {
	CandleData,
	OrderBookData,
	TickerData,
} from "@trading-model/contracts/market-data.types";

import type {
	MarketType,
	SourceType,
} from "@trading-model/contracts/market-data.types";

export {
	MarketType,
	SourceType,
} from "@trading-model/contracts/market-data.types";

/** Trades of one symbol in one closed minute (ADR-0099 `trades` group), base asset quantities. */
export interface TradeBarData {
	symbol: string;
	market: MarketType;
	source: SourceType;
	/** Minute open time, ms. */
	timestamp: number;
	tradeCount: number;
	volume: number;
	/** Volume of the taker buys. */
	buyVolume: number;
	maxTradeQuantity: number;
}

/**
 * One keyset page of a market data table (ADR-0054): rows in
 * (`timestamp`, `id`) order, strictly after `after`, `timestamp` in
 * [`from`, `to`), at most `limit` of them.
 */
export interface MarketDataPage {
	limit: number;
	/** Key of the last row of the previous page. */
	after?: { timestamp: number; id: number };
	/** Epoch milliseconds, inclusive. */
	from?: number;
	/** Epoch milliseconds, exclusive. */
	to?: number;
}

/** Accepted trading symbol (`SYMBOLS_TO_TRACK`, HTTP routes). */
export const SYMBOL_PATTERN = /^[A-Z0-9]+$/;
