import {
	Price,
	TradingSymbol,
	UnixTimestamp,
	Volume,
} from "@trading-model/primitives/primitives";
import { makeCandle } from "../fixtures/market-data.fixture";

export const SYMBOL = TradingSymbol.of("BTCUSDT");
const MINUTE = 60_000;
const T0 = 1_700_000_000_000;

/** Close time of candle `idx` (candle 0 opens at T0). */
export const closeOf = (idx: number) => T0 + (idx + 1) * MINUTE - 1;

export function waveCandle(idx: number) {
	const price = 100 + 10 * Math.sin(idx) + idx;
	return makeCandle({
		symbol: SYMBOL,
		timestamp: UnixTimestamp.of(T0 + idx * MINUTE),
		closeTimestamp: UnixTimestamp.of(closeOf(idx)),
		open: Price.of(price - 1),
		high: Price.of(price + 2),
		low: Price.of(price - 2),
		close: Price.of(price),
		volume: Volume.of(1000 + 37 * idx),
	});
}
