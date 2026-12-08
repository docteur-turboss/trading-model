import type { SymbolInterval } from "@trading-model/contracts/candlestick-query";
import type {
	PositiveInt,
	TradingSymbol,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";

/** Base query parameters shared across Binance market-data endpoints. */
export interface BinanceQueryParams {
	symbol: TradingSymbol;
	limit?: number | PositiveInt;
	startTime?: UnixTimestamp;
}

function buildUrl(
	path: string,
	params: Record<string, string | number | undefined>
): string {
	const defined = Object.entries(params)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => [key, String(value)]);
	const qs = new URLSearchParams(defined).toString();
	return qs ? `${path}?${qs}` : path;
}

export const BINANCE_ENDPOINTS = {
	depth: (query?: Partial<BinanceQueryParams>): string =>
		buildUrl("/api/v3/depth", {
			symbol: query?.symbol,
			limit: query?.limit,
		}),

	candlesticks: (
		query?: Partial<BinanceQueryParams> & SymbolInterval
	): string =>
		buildUrl("/api/v3/klines", {
			symbol: query?.symbol,
			interval: query?.interval,
			startTime: query?.startTime,
			limit: query?.limit,
		}),

	change24hrStats: (symbol?: TradingSymbol[]): string =>
		symbol?.length
			? `/api/v3/ticker/24hr?symbols=${encodeURIComponent(JSON.stringify(symbol))}`
			: "/api/v3/ticker/24hr",
};
