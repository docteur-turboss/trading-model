import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { CandleInterval } from "@trading-model/contracts/market-data.types";
import { Limit, TradingSymbol } from "@trading-model/primitives/primitives";

jest.mock("../../../../../src/adapters/outbound/binance/endpoints", () => ({
	BINANCE_ENDPOINTS: {
		depth: jest.fn((..._args: any[]) => "/api/v3/depth"),
		candlesticks: jest.fn((..._args: any[]) => "/api/v3/klines"),
		change24hrStats: jest.fn((..._args: any[]) => "/api/v3/ticker/24hr"),
	},
}));

jest.mock("../../../../../src/adapters/outbound/binance/weights", () => ({
	BINANCE_WEIGHTS: {
		depth: jest.fn((..._args: any[]) => 5),
		candlesticks: jest.fn((..._args: any[]) => 2),
		change24hrStats: jest.fn((..._args: any[]) => 2),
	},
}));

import { createBinanceClient } from "../../../../../src/adapters/outbound/binance/binance.client";

const BTC = TradingSymbol.of("BTCUSDT");
const MOCK_GET = jest.fn<(...args: any[]) => any>();
const { get24hrTickerStats, getCandlestickData, getOrderBook } =
	createBinanceClient({ get: MOCK_GET } as never);

const LIMIT_100 = Limit.of(100, 5000);
const CANDLES = {
	symbol: BTC,
	limit: LIMIT_100,
	interval: CandleInterval.Min1,
};

describe("BinanceClient", () => {
	beforeEach(() => {
		jest.clearAllMocks();
		MOCK_GET.mockResolvedValue({ data: [] });
	});

	it.each([
		["getOrderBook", () => getOrderBook({ symbol: BTC }), "depth", 5],
		["getCandlestickData", () => getCandlestickData(CANDLES), "klines", 2],
		["get24hrTickerStats", () => get24hrTickerStats([BTC]), "ticker/24hr", 2],
		["get24hrTickerStats()", () => get24hrTickerStats(), "ticker/24hr", 2],
	])(
		"%s calls its endpoint with its weight",
		async (_n, call, path, weight) => {
			await call();
			expect(MOCK_GET).toHaveBeenCalledWith(`/api/v3/${path}`, { weight });
		}
	);
});
