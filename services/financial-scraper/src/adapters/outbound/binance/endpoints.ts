import type { SymbolInterval } from "@trading-model/contracts/candlestick-query";
import type {
	PositiveInt,
	TradingSymbol,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";

export interface BinanceQueryParams {
	symbol: TradingSymbol;
	limit?: number | PositiveInt;
	startTime?: UnixTimestamp;
}

/** Either a time window (under 1 h) or the trades from an id on. */
export interface AggTradesQuery {
	symbol: TradingSymbol;
	startTime?: number;
	endTime?: number;
	fromId?: number;
	limit: number;
}

function buildUrl(
	path: string,
	params: Record<string, string | number | undefined>
): string {
	const defined = Object.entries(params)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => [key, String(value)]);
	return `${path}?${new URLSearchParams(defined)}`;
}

export const BINANCE_ENDPOINTS = {
	depth: ({ symbol, limit }: BinanceQueryParams): string =>
		buildUrl("/api/v3/depth", { symbol, limit }),

	candlesticks: ({
		symbol,
		interval,
		startTime,
		limit,
	}: BinanceQueryParams & SymbolInterval) =>
		buildUrl("/api/v3/klines", { symbol, interval, startTime, limit }),

	aggTrades: ({ symbol, startTime, endTime, fromId, limit }: AggTradesQuery) =>
		buildUrl("/api/v3/aggTrades", {
			symbol,
			startTime,
			endTime,
			fromId,
			limit,
		}),

	change24hrStats: (symbol?: TradingSymbol[]): string =>
		symbol?.length
			? `/api/v3/ticker/24hr?symbols=${encodeURIComponent(JSON.stringify(symbol))}`
			: "/api/v3/ticker/24hr",
};
