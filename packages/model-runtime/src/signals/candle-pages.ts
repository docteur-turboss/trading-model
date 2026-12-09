import {
	type CandleData,
	CandleInterval,
	MarketType,
	SourceType,
} from "@trading-model/contracts/market-data.types";
import {
	NonNegativeInt,
	Price,
	ServiceId,
	TradingSymbol,
	UnixTimestamp,
	URLString,
	Volume,
} from "@trading-model/primitives/primitives";
import type { HttpClient } from "@trading-model/runtime-http/http-client";
import { z } from "zod";

const price = z.number().transform((value) => Price.of(value));

const Page = z.object({
	rows: z.array(
		z.object({
			source: z.enum(
				SourceType.values() as [SourceType, ...SourceType[]],
				`Source is required and must be part of: ${SourceType.values().join(", ")}`
			),
			market: z.enum(
				MarketType.values() as [MarketType, ...MarketType[]],
				`Market is required and must be part of: ${MarketType.values().join(", ")}`
			),
			interval: z.enum(
				CandleInterval.values() as [CandleInterval, ...CandleInterval[]]
			),
			low: price,
			open: price,
			high: price,
			close: price,
			volume: z.number().transform((value) => Volume.of(value)),
			trades: z.number().int().optional(),
			timestamp: z.iso.datetime(),
			closeTimestamp: z.iso.datetime(),
		})
	),
	nextCursor: z.string().nullable(),
});

/**
 * One-minute candles, one per open time, in route order, from the keyset pages
 * of the scraper's `GET /v2/candles/symbols/:symbol` (`after` = `nextCursor`,
 * until null). `url` carries `from`, `to` and `limit`.
 */
export async function fetchMinuteCandles(
	http: HttpClient,
	url: string,
	symbol: string,
	signal?: AbortSignal
): Promise<CandleData[]> {
	const id = TradingSymbol.of(symbol);
	const candles: CandleData[] = [];
	let after = "";
	do {
		const page = await http.get(
			URLString.of(`${url}${after}`),
			{ serviceName: ServiceId.of("financial-scraper"), signal },
			Page
		);
		if (!page) {
			throw new Error(`Empty candle page for ${id}`);
		}
		for (const row of page.rows) {
			const timestamp = UnixTimestamp.of(Date.parse(row.timestamp));
			const closeTimestamp = UnixTimestamp.of(Date.parse(row.closeTimestamp));
			const trades =
				row.trades === undefined ? undefined : NonNegativeInt.of(row.trades);
			if (
				row.interval === CandleInterval.Min1 &&
				candles[candles.length - 1]?.timestamp !== timestamp
			) {
				candles.push({
					...row,
					trades,
					symbol: id,
					timestamp,
					closeTimestamp,
				});
			}
		}
		after = page.nextCursor ? `&after=${page.nextCursor}` : "";
	} while (after);
	return candles;
}
