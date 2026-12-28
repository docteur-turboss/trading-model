import {
	CandleInterval,
	type SourceType,
} from "@trading-model/contracts/market-data.types";
import {
	type TradingSymbol,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";
import { HOUR_MS } from "@trading-model/primitives/time";
import type { Pool, RowDataPacket } from "mysql2";
import type {
	CandleData,
	MarketDataPage,
} from "../../../../domain/market-data.types";
import type {
	CandleSeries,
	LastCandle,
} from "../../../../domain/market-data-snapshot";
import { defineUpsert, type PageRow, pagedSelect } from "./market-table";

interface CandleRow extends PageRow {
	low: number;
	open: number;
	high: number;
	close: number;
	symbol: string;
	market: string;
	source: string;
	volume: number;
	interval: string;
	trades: number | null;
	closeTimestamp: Date;
}

// Every column, in the order of the JSON rows; DECIMAL read as numbers.
const COLUMNS =
	"id, CAST(low AS DOUBLE) AS low, CAST(open AS DOUBLE) AS open, CAST(high AS DOUBLE) AS high, CAST(close AS DOUBLE) AS close, symbol, market, source, CAST(volume AS DOUBLE) AS volume, interval_value AS `interval`, trades, timestamp, close_timestamp AS closeTimestamp";

export const insertCandles = defineUpsert<CandleData>({
	table: "market_candles",
	columns: [
		"symbol",
		"market",
		"source",
		"interval_value",
		"open",
		"high",
		"low",
		"close",
		"volume",
		"trades",
		"timestamp",
		"close_timestamp",
	],
	update: [
		"open",
		"high",
		"low",
		"close",
		"volume",
		"trades",
		"close_timestamp",
	],
	mapRow: (item) => [
		item.symbol,
		item.market,
		item.source,
		item.interval,
		item.open,
		item.high,
		item.low,
		item.close,
		item.volume,
		item.trades ?? null,
		new Date(item.timestamp),
		new Date(item.closeTimestamp),
	],
});

/** Paged candles of a symbol; index `(symbol, timestamp, id)` serves the read (migrate.mjs `index-build`). */
export const selectCandlesBy = {
	symbol: async (db: Pool, symbol: TradingSymbol, page: MarketDataPage) =>
		(
			await pagedSelect<CandleRow>(
				db,
				"market_candles",
				COLUMNS,
				"symbol = ?",
				[symbol],
				page
			)
		).map(({ trades, ...row }) => (trades === null ? row : { ...row, trades })),
};

interface LatestRow extends RowDataPacket {
	symbol: string;
	close: number;
	closeTimestamp: Date;
}

/** Older candles are past every risk-execution halt threshold (15 min); the bound keeps a read to one hour of rows per symbol, index-build done or not (issue #2592). */
const LATEST_WINDOW_MS = HOUR_MS;
/** A slow read fails fast instead of holding one of the 10 pool connections. */
const LATEST_MAX_EXECUTION_MS = 2_000;
const LATEST_BRANCH = `(SELECT symbol, CAST(close AS DOUBLE) AS close, close_timestamp AS closeTimestamp FROM market_candles
 WHERE symbol = ? AND timestamp >= ? AND close_timestamp <= ? AND (? IS NULL OR source = ?) AND (? IS NULL OR interval_value = ?) ORDER BY close_timestamp DESC, id DESC LIMIT 1)`;

/** Newest candle closed by `now` and opened within the last hour (3 bars of `interval` when given), of each symbol, of the `source` and `interval` when given (one row per symbol, highest id on a tie). */
export async function selectLatestClosedCandles(
	db: Pool,
	symbols: readonly string[],
	now: Date,
	{ source, interval }: { source?: SourceType; interval?: CandleInterval } = {}
): Promise<LatestRow[]> {
	const unique = [...new Set(symbols)];
	const window = Math.max(
		LATEST_WINDOW_MS,
		interval ? 3 * CandleInterval.toMs(interval) : 0
	);
	const from = new Date(now.getTime() - window);
	const [rows] = await db.promise().query<LatestRow[]>(
		unique
			.map(() => LATEST_BRANCH)
			.join(" UNION ALL ")
			.replace(
				"SELECT",
				`SELECT /*+ MAX_EXECUTION_TIME(${LATEST_MAX_EXECUTION_MS}) */`
			),
		unique.flatMap((symbol) => [
			symbol,
			from,
			now,
			source ?? null,
			source ?? null,
			interval ?? null,
			interval ?? null,
		])
	);
	return rows;
}

interface LastRow extends RowDataPacket {
	openTime: Date;
	close: number;
}

/** Newest persisted candle of the series (undefined: none). */
export async function lastCandle(
	db: Pool,
	series: CandleSeries
): Promise<LastCandle | undefined> {
	const [rows] = await db
		.promise()
		.query<LastRow[]>(
			"SELECT timestamp AS openTime, CAST(close AS DOUBLE) AS close FROM market_candles WHERE source = ? AND symbol = ? AND interval_value = ? ORDER BY timestamp DESC LIMIT 1",
			[series.source, series.symbol, series.interval]
		);
	const [row] = rows;
	return (
		row && {
			openTime: UnixTimestamp.of(row.openTime.getTime()),
			close: row.close,
		}
	);
}
