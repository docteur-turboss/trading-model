import type {
	Binance24hrTickerStats,
	BinanceCandlestickData,
	BinanceDepthEntry,
	BinanceDepthResponse,
} from "../../src/adapters/outbound/binance/binance.api";

// Wire format of GET /api/v3/depth: levels are [price, quantity] string tuples.
export const mockDepthResponse: BinanceDepthResponse = {
	bids: [
		["0.0024", "10.0"],
		["0.0023", "5.0"],
	] as unknown as BinanceDepthEntry[],
	asks: [
		["0.0026", "8.0"],
		["0.0027", "3.0"],
	] as unknown as BinanceDepthEntry[],
};

export const mockCandlestickResponse: BinanceCandlestickData[] = [
	{
		openTime: 1499040000000 as any,
		open: "0.01634790" as any,
		high: "0.80000000" as any,
		low: "0.01575800" as any,
		close: "0.01577100" as any,
		volume: "148976.11427815" as any,
		closeTime: 1499644799999 as any,
		numberOfTrades: 308,
	},
];

export const mock24hrTickerResponse: Binance24hrTickerStats[] = [
	{
		symbol: "BTCUSDT" as any,
		openPrice: "99.00000000" as any,
		highPrice: "100.00000000" as any,
		lowPrice: "0.10000000" as any,
		lastPrice: "4.00000200" as any,
		volume: "8913.30000000" as any,
		openTime: 1499783040000 as any,
		closeTime: 1499869440000 as any,
	},
];
