import type { SymbolInterval } from "@trading-model/contracts/candlestick-query";
import type { OrderBookLevel } from "@trading-model/contracts/market-data.types";
import {
	MarketType,
	SourceType,
} from "@trading-model/contracts/market-data.types";
import {
	Price,
	UnixTimestamp,
	Volume,
} from "@trading-model/primitives/primitives";
import type { OrderBookData } from "../../../../domain/market-data.types";
import type { BinanceDepthEntry, BinanceDepthResponse } from "../binance.api";

function parseOrderBookSide(entries: BinanceDepthEntry[]): Set<OrderBookLevel> {
	return new Set(
		entries.map(([price, qty]) => ({
			price: Price.of(Number(price)),
			quantity: Volume.of(Number(qty)),
		}))
	);
}

export function normalizeOrderBook(
	query: Pick<SymbolInterval, "symbol">,
	payload: BinanceDepthResponse
): OrderBookData {
	return {
		symbol: query.symbol,
		source: SourceType.Binance,
		market: MarketType.Crypto,
		bids: parseOrderBookSide(payload.bids),
		asks: parseOrderBookSide(payload.asks),
		timestamp: UnixTimestamp.now(),
	};
}
