import {
	type CandleData,
	CandleInterval,
} from "@trading-model/contracts/market-data.types";
import {
	NonNegativeInt,
	ServiceId,
	TradingSymbol,
	UnixTimestamp,
	URLString,
} from "@trading-model/primitives/primitives";
import type { HttpClient } from "@trading-model/runtime-http/http-client";
import { z } from "zod";
import { BaseMarketDataShape, OhlcvShape } from "../schemas/market-data-schema";

const Page = z.object({
	rows: z.array(
		z.object({
			source: BaseMarketDataShape.source,
			market: BaseMarketDataShape.market,
			interval: z.enum(
				CandleInterval.values() as [CandleInterval, ...CandleInterval[]]
			),
			...OhlcvShape,
			trades: z.number().int().optional(),
			timestamp: z.iso.datetime(),
			closeTimestamp: z.iso.datetime(),
		})
	),
	nextCursor: z.string().nullable(),
});

/**
 * Walks the keyset pages of the scraper's `GET /v2/candles/symbols/:symbol`
 * (`after` = `nextCursor`, until null) and yields every row as a candle, in
 * route order. `url` carries `from`, `to` and `limit`; the caller filters.
 */
export async function* fetchCandlePages(
	http: HttpClient,
	url: string,
	symbol: TradingSymbol,
	signal?: AbortSignal
): AsyncGenerator<CandleData> {
	let after = "";
	do {
		const page = await http.get(
			URLString.of(`${url}${after}`),
			{ serviceName: ServiceId.of("financial-scraper"), signal },
			Page
		);
		if (!page) {
			throw new Error(`Empty candle page for ${symbol}`);
		}
		for (const row of page.rows) {
			yield {
				...row,
				trades:
					row.trades === undefined ? undefined : NonNegativeInt.of(row.trades),
				symbol,
				timestamp: UnixTimestamp.of(Date.parse(row.timestamp)),
				closeTimestamp: UnixTimestamp.of(Date.parse(row.closeTimestamp)),
			};
		}
		after = page.nextCursor ? `&after=${page.nextCursor}` : "";
	} while (after);
}

/** One-minute candles of `fetchCandlePages`, one per open time, in route order. */
export async function fetchMinuteCandles(
	http: HttpClient,
	url: string,
	symbol: string,
	signal?: AbortSignal
): Promise<CandleData[]> {
	const id = TradingSymbol.of(symbol);
	const candles: CandleData[] = [];
	for await (const row of fetchCandlePages(http, url, id, signal)) {
		if (
			row.interval === CandleInterval.Min1 &&
			candles[candles.length - 1]?.timestamp !== row.timestamp
		) {
			candles.push(row);
		}
	}
	return candles;
}
