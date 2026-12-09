import type { CandlestickQuery } from "@trading-model/contracts/candlestick-query";
import type { TradingSymbol } from "@trading-model/primitives/primitives";
import type { AxiosInstance } from "axios";
import type {
	Binance24hrTickerStats,
	BinanceDepthResponse,
	RawBinanceCandlestick,
} from "./binance.api";
import { BINANCE_ENDPOINTS, type BinanceQueryParams } from "./endpoints";
import { BINANCE_WEIGHTS } from "./weights";

export type BinanceClient = ReturnType<typeof createBinanceClient>;

export function createBinanceClient(http: AxiosInstance) {
	async function getOrderBook(
		query: BinanceQueryParams,
		signal?: AbortSignal
	): Promise<BinanceDepthResponse> {
		const { symbol, limit = 100 } = query;
		const weight = BINANCE_WEIGHTS.depth(limit);
		const url = BINANCE_ENDPOINTS.depth({ symbol, limit });
		return (await http.get(url, { weight, signal })).data;
	}

	async function getCandlestickData(
		query: CandlestickQuery,
		signal?: AbortSignal
	): Promise<RawBinanceCandlestick[]> {
		const url = BINANCE_ENDPOINTS.candlesticks({
			...query,
			limit: query.limit ?? 500,
		});
		const weight = BINANCE_WEIGHTS.candlesticks();
		return (await http.get(url, { weight, signal })).data;
	}

	async function get24hrTickerStats(
		symbol?: TradingSymbol[],
		signal?: AbortSignal
	): Promise<Binance24hrTickerStats[]> {
		const weight = BINANCE_WEIGHTS.change24hrStats((symbol ?? []).length);
		const url = BINANCE_ENDPOINTS.change24hrStats(symbol);
		return (await http.get(url, { weight, signal })).data;
	}

	return { getOrderBook, getCandlestickData, get24hrTickerStats };
}
