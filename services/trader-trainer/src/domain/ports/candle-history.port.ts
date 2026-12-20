import type { CandleData } from "@trading-model/contracts/market-data.types";
import type { MarketRecords } from "@trading-model/model-runtime/features/market-groups";
import type { TradingSymbol } from "../market-data-types";

/** Stored candles of a symbol: the source of the training dataset. */
export interface CandleHistoryPort {
	/**
	 * The newest `size` one-minute candles of `symbol` closed at or before
	 * `at` (epoch ms), oldest first, no duplicate: nothing after `at` is read
	 * (point-in-time, ADR-0030).
	 */
	loadWindow(
		symbol: TradingSymbol,
		at: number,
		size: number
	): Promise<CandleData[]>;
	/** Close time of the newest candle closed in the `maxAgeMs` before `at`, undefined when none: a light read. */
	newestClose(
		symbol: TradingSymbol,
		at: number,
		maxAgeMs: number
	): Promise<number | undefined>;
	/** Stored order books and trade aggregates of `symbol` in [from, to) (ADR-0099). */
	marketRecords(
		symbol: TradingSymbol,
		from: number,
		to: number
	): Promise<MarketRecords>;
}
