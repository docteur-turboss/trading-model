import type {
	TradingSymbol,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";
import type { Pool } from "mysql2";
import type {
	MarketDataPage,
	TickerData,
} from "../../../../domain/market-data.types";
import { defineUpsert, type PageRow, pagedSelect } from "./market-table";

interface TickerRow extends PageRow {
	low: number;
	open: number;
	high: number;
	last: number;
	symbol: string;
	market: string;
	source: string;
	volume: number;
	closeTimestamp: Date;
}

// Every column, in the order of the JSON rows; DECIMAL read as numbers.
const COLUMNS =
	"id, CAST(low AS DOUBLE) AS low, CAST(open AS DOUBLE) AS open, CAST(high AS DOUBLE) AS high, CAST(last AS DOUBLE) AS last, symbol, market, source, CAST(volume AS DOUBLE) AS volume, timestamp, close_time AS closeTimestamp";

export const insertTicker = defineUpsert<TickerData>({
	table: "market_tickers",
	columns: [
		"symbol",
		"market",
		"source",
		"open",
		"high",
		"low",
		"last",
		"volume",
		"timestamp",
		"close_time",
	],
	update: ["open", "high", "low", "last", "volume", "close_time"],
	mapRow: (item) => [
		item.symbol,
		item.market,
		item.source,
		item.open,
		item.high,
		item.low,
		item.last,
		item.volume,
		new Date(item.timestamp),
		new Date(item.closeTimestamp),
	],
});

/** Query helpers for the market_tickers table; index `(symbol, timestamp, id)` serves the paged symbol read (migrate.mjs `index-build`). */
export const selectTickerBy = {
	symbol: (db: Pool, symbol: TradingSymbol, page: MarketDataPage) =>
		pagedSelect<TickerRow>(
			db,
			"market_tickers",
			COLUMNS,
			"symbol = ?",
			[symbol],
			page
		),
	// GROUP BY symbol is a loose scan of `(symbol, timestamp, id)`: one probe per symbol, not the table.
	at: (db: Pool, timestamp: UnixTimestamp, page: MarketDataPage) =>
		pagedSelect<TickerRow>(
			db,
			"market_tickers",
			COLUMNS,
			"id IN (SELECT newest.id FROM market_tickers AS newest INNER JOIN (SELECT symbol, MAX(timestamp) AS at FROM market_tickers WHERE timestamp <= ? GROUP BY symbol) AS latest ON newest.symbol = latest.symbol AND newest.timestamp = latest.at)",
			[new Date(timestamp)],
			page
		),
};
