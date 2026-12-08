import type { OhlcvFields } from "@trading-model/contracts/market-data.types";
import {
	type TradingSymbol,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";

/** Binance sends numeric values as strings; these branded types distinguish them at the type level. */
type PriceString = string & { readonly brand: "PriceString" };
type VolumeString = string & { readonly brand: "VolumeString" };

/** A single depth level as sent by Binance: a `[price, quantity]` tuple. */
export type BinanceDepthEntry = [price: PriceString, qty: VolumeString];

export interface BinanceDepthResponse {
	bids: BinanceDepthEntry[];
	asks: BinanceDepthEntry[];
}

/** Parsed candlestick with named fields and branded types. */
export interface BinanceCandlestickData
	extends OhlcvFields<PriceString, VolumeString> {
	openTime: UnixTimestamp;
	closeTime: UnixTimestamp;
	numberOfTrades: number;
}

export type BinanceCandlestickDataResponse = BinanceCandlestickData[];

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

/** Convert a raw API tuple to a named-field object. */
export function parseCandlestick(
	raw: RawBinanceCandlestick
): BinanceCandlestickData {
	const [
		openTime,
		open,
		high,
		low,
		close,
		volume,
		closeTime,
		,
		numberOfTrades,
	] = raw;
	return {
		openTime: UnixTimestamp.of(openTime),
		open: open as PriceString,
		high: high as PriceString,
		low: low as PriceString,
		close: close as PriceString,
		volume: volume as VolumeString,
		closeTime: UnixTimestamp.of(closeTime),
		numberOfTrades,
	};
}

export interface Binance24hrTickerStats {
	symbol: TradingSymbol;
	lastPrice: PriceString;
	openPrice: PriceString;
	highPrice: PriceString;
	lowPrice: PriceString;
	volume: VolumeString;
	openTime: UnixTimestamp;
	closeTime: UnixTimestamp;
}

export type Binance24hrTickerStatsResponse = Binance24hrTickerStats[];
