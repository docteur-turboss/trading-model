import type {
	TradingSymbol,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";

/** A single depth level as sent by Binance: a `[price, quantity]` string tuple. */
export type BinanceDepthEntry = [price: string, qty: string];

export interface BinanceDepthResponse {
	bids: BinanceDepthEntry[];
	asks: BinanceDepthEntry[];
}

/** Raw candlestick tuple of the Binance REST API; the quote and taker volumes are not read. */
export type RawBinanceCandlestick = [
	openTime: number,
	open: string,
	high: string,
	low: string,
	close: string,
	volume: string,
	closeTime: number,
	quoteAssetVolume: string,
	numberOfTrades: number,
	...unread: string[],
];

export interface Binance24hrTickerStats {
	symbol: TradingSymbol;
	lastPrice: string;
	openPrice: string;
	highPrice: string;
	lowPrice: string;
	volume: string;
	openTime: UnixTimestamp;
	closeTime: UnixTimestamp;
}
