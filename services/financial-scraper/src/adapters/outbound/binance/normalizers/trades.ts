import {
	MarketType,
	SourceType,
} from "@trading-model/contracts/market-data.types";
import type { TradingSymbol } from "@trading-model/primitives/primitives";
import { MINUTE_MS } from "../../../../domain/cron-period";
import type { TradeBarData } from "../../../../domain/market-data.types";
import type { BinanceAggTrade } from "../binance.api";

export { MINUTE_MS };

/** Aggregate trades of the minutes in [from, to), both minute boundaries. */
export interface RawTradeWindow {
	trades: BinanceAggTrade[];
	from: number;
	to: number;
}

/**
 * One bar per minute of [from, to) holding at least one trade. Throws on an
 * unreadable trade: the whole part is left out (a bar must not miss a trade).
 */
export function normalizeTradeBars(
	symbol: TradingSymbol,
	{ trades, from, to }: RawTradeWindow
): TradeBarData[] {
	const bars = new Map<number, TradeBarData>();
	for (const trade of trades) {
		const quantity = Number(trade.q);
		if (
			!(Number.isFinite(quantity) && quantity > 0 && Number.isFinite(trade.T))
		) {
			throw new Error(`Unreadable aggregate trade ${trade.a}`);
		}
		if (trade.T < from || trade.T >= to) {
			continue;
		}
		const timestamp = Math.floor(trade.T / MINUTE_MS) * MINUTE_MS;
		const bar = bars.get(timestamp) ?? {
			symbol,
			market: MarketType.Crypto,
			source: SourceType.Binance,
			timestamp,
			tradeCount: 0,
			volume: 0,
			buyVolume: 0,
			maxTradeQuantity: 0,
		};
		bar.tradeCount += 1;
		bar.volume += quantity;
		bar.buyVolume += trade.m ? 0 : quantity;
		bar.maxTradeQuantity = Math.max(bar.maxTradeQuantity, quantity);
		bars.set(timestamp, bar);
	}
	return [...bars.values()].sort(
		(left, right) => left.timestamp - right.timestamp
	);
}
