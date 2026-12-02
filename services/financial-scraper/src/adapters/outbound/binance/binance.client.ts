import type { CandlestickQuery } from "@trading-model/contracts/candlestick-query";
import type { TradingSymbol } from "@trading-model/primitives/primitives";
import type { AxiosInstance } from "axios";
import type {
	Binance24hrTickerStatsResponse,
	BinanceCandlestickDataResponse,
	BinanceDepthResponse,
} from "./binance.api";
import { parseCandlestick, type RawBinanceCandlestick } from "./binance.api";
import { BINANCE_ENDPOINTS, type BinanceQueryParams } from "./endpoints";
import { BINANCE_WEIGHTS } from "./weights";

export type BinanceClient = ReturnType<typeof createBinanceClient>;

/** The three market data requests of Binance, over `http`. */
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
	): Promise<BinanceCandlestickDataResponse> {
		const { symbol, interval, startTime, limit = 500 } = query;
		const url = BINANCE_ENDPOINTS.candlesticks({
			symbol,
			interval,
			startTime,
			limit,
		});
		const raw = (
			await http.get(url, { weight: BINANCE_WEIGHTS.candlesticks(), signal })
		).data as unknown[][];
		return raw.map((tuple) => parseCandlestick(tuple as RawBinanceCandlestick));
	}

	async function get24hrTickerStats(
		symbol?: TradingSymbol[],
		signal?: AbortSignal
	): Promise<Binance24hrTickerStatsResponse> {
		const weight = BINANCE_WEIGHTS.change24hrStats((symbol ?? []).length);
		const url = BINANCE_ENDPOINTS.change24hrStats(symbol);
		return (await http.get(url, { weight, signal })).data;
	}

	return { getOrderBook, getCandlestickData, get24hrTickerStats };
}
