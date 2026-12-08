import { describe, expect, it } from "@jest/globals";
import { CandleInterval } from "@trading-model/contracts/market-data.types";
import {
	TradingSymbol,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";
import { BINANCE_ENDPOINTS } from "../../../../../src/adapters/outbound/binance/endpoints";

const BTC = TradingSymbol.of("BTCUSDT");

describe("BINANCE_ENDPOINTS", () => {
	it.each([
		[
			BINANCE_ENDPOINTS.depth({ symbol: BTC, limit: 100 }),
			"depth?symbol=BTCUSDT&limit=100",
		],
		[BINANCE_ENDPOINTS.depth(), "depth"],
		[
			BINANCE_ENDPOINTS.candlesticks({
				symbol: BTC,
				interval: CandleInterval.Min1,
				startTime: UnixTimestamp.of(1620000000000),
				limit: 100,
			}),
			"klines?symbol=BTCUSDT&interval=1m&startTime=1620000000000&limit=100",
		],
		[BINANCE_ENDPOINTS.candlesticks(), "klines"],
		[
			BINANCE_ENDPOINTS.change24hrStats([BTC, BTC]),
			"ticker/24hr?symbols=%5B%22BTCUSDT%22%2C%22BTCUSDT%22%5D",
		],
		[BINANCE_ENDPOINTS.change24hrStats(), "ticker/24hr"],
	])("builds %s", (url, expected) => {
		expect(url).toBe(`/api/v3/${expected}`);
	});
});
