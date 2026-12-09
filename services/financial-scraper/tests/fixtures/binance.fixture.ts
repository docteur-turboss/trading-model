import type {
	Binance24hrTickerStats,
	BinanceDepthResponse,
	RawBinanceCandlestick,
} from "../../src/adapters/outbound/binance/binance.api";

// Wire format of GET /api/v3/depth: levels are [price, quantity] string tuples.
export const mockDepthResponse: BinanceDepthResponse = {
	bids: [
		["0.0024", "10.0"],
		["0.0023", "5.0"],
	],
	asks: [
		["0.0026", "8.0"],
		["0.0027", "3.0"],
	],
};

// Wire format of GET /api/v3/klines: one tuple per candle.
export const mockCandlestickResponse: RawBinanceCandlestick[] = [
	[
		1499040000000,
		"0.01634790",
		"0.80000000",
		"0.01575800",
		"0.01577100",
		"148976.11427815",
		1499644799999,
		"2434.19055334",
		308,
	],
];

export const mock24hrTickerResponse: Binance24hrTickerStats[] = [
	{
		symbol: "BTCUSDT" as any,
		openPrice: "99.00000000",
		highPrice: "100.00000000",
		lowPrice: "0.10000000",
		lastPrice: "4.00000200",
		volume: "8913.30000000",
		openTime: 1499783040000 as any,
		closeTime: 1499869440000 as any,
	},
];
