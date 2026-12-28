import type {
	NonNegativeInt,
	Price,
	TradingSymbol,
	UnixTimestamp,
	Volume,
} from "@trading-model/primitives/primitives";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "@trading-model/primitives/time";

/** The members of a string enum, without the `values` merged into it. */
const stringValues = <TEnum>(members: object) =>
	Object.values(members).filter(
		(value): value is TEnum => typeof value === "string"
	);

export enum MarketType {
	Crypto = "crypto",
	Equity = "equity",
	Bond = "bond",
	Etf = "etf",
	Fx = "fx",
	Future = "future",
}

export namespace MarketType {
	export const values = () => stringValues<MarketType>(MarketType);
}

export enum SourceType {
	Bloomberg = "bloomberg",
	Binance = "binance",
	Nyse = "nyse",
}

export namespace SourceType {
	export const values = () => stringValues<SourceType>(SourceType);
}

export enum CandleInterval {
	S1 = "1s",
	Min1 = "1m",
	Min3 = "3m",
	Min5 = "5m",
	Min15 = "15m",
	Min30 = "30m",
	H1 = "1h",
	H2 = "2h",
	H4 = "4h",
	H6 = "6h",
	H8 = "8h",
	H12 = "12h",
	D1 = "1d",
	D3 = "3d",
	W1 = "1w",
	Month1 = "1M",
}

export namespace CandleInterval {
	export const values = () => stringValues<CandleInterval>(CandleInterval);

	const UNIT_MS = {
		s: 1000,
		m: MINUTE_MS,
		h: HOUR_MS,
		d: DAY_MS,
		w: 604_800_000,
		M: 2_592_000_000,
	};

	/** Length of a bar in ms (a month = 30 d). */
	export const toMs = (interval: CandleInterval): number => {
		const [, count, unit] = /^(\d+)([smhdwM])$/.exec(interval) ?? [];
		return Number(count) * UNIT_MS[unit as keyof typeof UNIT_MS];
	};
}

interface BaseMarketData {
	symbol: TradingSymbol;
	source: SourceType;
	timestamp: UnixTimestamp;
	market: MarketType;
}

interface OhlcvFields<TPrice, TVolume> {
	open: TPrice;
	high: TPrice;
	low: TPrice;
	close: TPrice;
	volume: TVolume;
}

export interface CandleData extends BaseMarketData, OhlcvFields<Price, Volume> {
	/** Number of trades in the candle: 0 for a candle nobody traded in. */
	trades?: NonNegativeInt;
	interval: CandleInterval;
	closeTimestamp: UnixTimestamp;
}

export interface OrderBookLevel {
	price: Price;
	quantity: Volume;
}

export interface OrderBookData extends BaseMarketData {
	bids: Set<OrderBookLevel>;
	asks: Set<OrderBookLevel>;
}

export interface TickerData
	extends BaseMarketData,
		Omit<OhlcvFields<Price, Volume>, "close"> {
	last: Price;
	closeTimestamp: UnixTimestamp;
}
