import type { SymbolInterval } from "@trading-model/contracts/candlestick-query";
import {
	NonNegativeInt,
	Price,
	UnixTimestamp,
	Volume,
} from "@trading-model/primitives/primitives";
import { logger } from "@trading-model/runtime-http/logger";
import { CANDLES_REJECTED_TOTAL } from "../../../../config/metrics";
import type { CandleData } from "../../../../domain/market-data.types";
import { MarketType, SourceType } from "../../../../domain/market-data.types";
import type { RawBinanceCandlestick } from "../binance.api";

export function normalizeCandles(
	query: SymbolInterval,
	payload: RawBinanceCandlestick[]
): CandleData[] {
	const valid = payload.filter((candle) => {
		const [open, high, low, close, volume] = candle
			.slice(1, 6)
			.map((value) => (value === "" ? Number.NaN : Number(value)));
		const trades = candle[8];
		return (
			low > 0 &&
			low <= open &&
			low <= close &&
			high >= open &&
			high >= close &&
			volume >= 0 &&
			Number.isFinite(volume) &&
			Number.isInteger(trades) &&
			trades >= 0
		);
	});
	if (valid.length < payload.length) {
		CANDLES_REJECTED_TOTAL.inc(
			{ reason: "invalid" },
			payload.length - valid.length
		);
		logger.warn(
			"Binance candles dropped: invalid prices, volume or trade count",
			{
				context: {
					symbol: query.symbol,
					dropped: payload.length - valid.length,
				},
			}
		);
	}
	return valid.map(
		([openTime, open, high, low, close, volume, closeTime, , trades]) => ({
			symbol: query.symbol,
			interval: query.interval,
			open: Price.of(Number(open)),
			high: Price.of(Number(high)),
			low: Price.of(Number(low)),
			close: Price.of(Number(close)),
			volume: Volume.of(Number(volume)),
			closeTimestamp: UnixTimestamp.of(closeTime),
			trades: NonNegativeInt.of(trades),
			timestamp: UnixTimestamp.of(openTime),
			source: SourceType.Binance,
			market: MarketType.Crypto,
		})
	);
}
