import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { CandleInterval } from "@trading-model/contracts/market-data.types";
import {
	Limit,
	TradingSymbol,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";
import { createBinanceClient } from "../../../../../src/adapters/outbound/binance/binance.client";

const BTC = TradingSymbol.of("BTCUSDT");
const MOCK_GET = jest.fn<(...args: any[]) => any>();
const { get24hrTickerStats, getAggTrades, getCandlestickData, getOrderBook } =
	createBinanceClient({ get: MOCK_GET } as never);

const CANDLES = {
	symbol: BTC,
	limit: Limit.of(100, 5000),
	interval: CandleInterval.Min1,
	startTime: UnixTimestamp.of(1620000000000),
};

describe("BinanceClient", () => {
	beforeEach(() => {
		jest.clearAllMocks();
		MOCK_GET.mockResolvedValue({ data: [] });
	});

	it.each([
		[() => getOrderBook({ symbol: BTC }), "depth?symbol=BTCUSDT&limit=100", 5],
		[
			() => getCandlestickData(CANDLES),
			"klines?symbol=BTCUSDT&interval=1m&startTime=1620000000000&limit=100",
			2,
		],
		[
			() => get24hrTickerStats([BTC, BTC]),
			"ticker/24hr?symbols=%5B%22BTCUSDT%22%2C%22BTCUSDT%22%5D",
			2,
		],
		[() => get24hrTickerStats(), "ticker/24hr", 80],
		[
			() =>
				getAggTrades({
					symbol: BTC,
					startTime: 0,
					endTime: 59_999,
					limit: 1000,
				}),
			"aggTrades?symbol=BTCUSDT&startTime=0&endTime=59999&limit=1000",
			4,
		],
		[
			() => getAggTrades({ symbol: BTC, fromId: 7, limit: 1000 }),
			"aggTrades?symbol=BTCUSDT&fromId=7&limit=1000",
			4,
		],
	])("calls /api/v3/%#: %s with its weight", async (call, path, weight) => {
		await call();
		expect(MOCK_GET).toHaveBeenCalledWith(`/api/v3/${path}`, { weight });
	});
});
