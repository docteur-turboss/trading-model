import type { CandleData } from "@trading-model/contracts/market-data.types";
import type { ScraperClient } from "@trading-model/model-runtime/model-api/scraper-client";
import { MINUTE_MS } from "@trading-model/model-runtime/model-manifest";
import type { TradingSymbol } from "../../domain/market-data-types";
import type { CandleHistoryPort } from "../../domain/ports/candle-history.port";

/** The last `size` one-minute candles closed by `at`, from the scraper's MySQL, not the bus (ADR-0044). */
export class ScraperCandleHistory implements CandleHistoryPort {
	constructor(private readonly _scraper: ScraperClient) {}

	async loadWindow(
		symbol: TradingSymbol,
		at: number,
		size: number
	): Promise<CandleData[]> {
		const candles = await this._scraper.candles(
			symbol,
			at - size * MINUTE_MS,
			at,
			MINUTE_MS
		);
		return candles.filter((row) => row.closeTimestamp <= at).slice(-size);
	}

	async newestClose(
		symbol: TradingSymbol,
		at: number,
		maxAgeMs: number
	): Promise<number | undefined> {
		const candles = await this._scraper.candles(
			symbol,
			at - maxAgeMs,
			at,
			MINUTE_MS
		);
		return candles.reduce<number | undefined>(
			(max, { closeTimestamp }) =>
				closeTimestamp <= at && closeTimestamp > (max ?? 0)
					? closeTimestamp
					: max,
			undefined
		);
	}

	marketRecords(symbol: TradingSymbol, from: number, to: number) {
		return this._scraper.marketRecords(symbol, from, to);
	}
}
