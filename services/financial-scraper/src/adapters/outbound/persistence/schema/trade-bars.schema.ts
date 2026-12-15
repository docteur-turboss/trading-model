import type { Pool, RowDataPacket } from "mysql2";
import type { TradeBarData } from "../../../../domain/market-data.types";
import { defineUpsert } from "./market-table";

/** Upsert per-minute trade aggregates into market_trade_bars (ADR-0099), read back by `selectTradeBars`. */
export const insertTradeBars = defineUpsert<TradeBarData>({
	table: "market_trade_bars",
	columns: [
		"symbol",
		"market",
		"source",
		"timestamp",
		"trade_count",
		"volume",
		"buy_volume",
		"max_trade_quantity",
	],
	update: ["trade_count", "volume", "buy_volume", "max_trade_quantity"],
	mapRow: (item) => [
		item.symbol,
		item.market,
		item.source,
		new Date(item.timestamp),
		item.tradeCount,
		item.volume,
		item.buyVolume,
		item.maxTradeQuantity,
	],
});

/**
 * The bars of a series (symbol, market, source) opened in `[from, to)` (ms),
 * oldest first (equality on the first three primary key columns, then a
 * range on `timestamp`).
 */
export async function selectTradeBars(
	db: Pool,
	{
		symbol,
		market,
		source,
		from,
		to,
		limit,
	}: Pick<TradeBarData, "symbol" | "market" | "source"> & {
		from: number;
		to: number;
		limit: number;
	}
): Promise<TradeBarData[]> {
	const [rows] = await db.promise().query<
		(RowDataPacket & {
			timestamp: Date;
			tradeCount: number;
			volume: number;
			buyVolume: number;
			maxTradeQuantity: number;
		})[]
	>(
		`SELECT /*+ MAX_EXECUTION_TIME(10000) */ timestamp, trade_count AS tradeCount,
			CAST(volume AS DOUBLE) AS volume, CAST(buy_volume AS DOUBLE) AS buyVolume,
			CAST(max_trade_quantity AS DOUBLE) AS maxTradeQuantity
		FROM market_trade_bars
		WHERE symbol = ? AND market = ? AND source = ? AND timestamp >= ? AND timestamp < ?
		ORDER BY timestamp LIMIT ?`,
		[symbol, market, source, new Date(from), new Date(to), limit]
	);
	return rows.map((row) => ({
		symbol,
		market,
		source,
		timestamp: row.timestamp.getTime(),
		tradeCount: row.tradeCount,
		volume: row.volume,
		buyVolume: row.buyVolume,
		maxTradeQuantity: row.maxTradeQuantity,
	}));
}
