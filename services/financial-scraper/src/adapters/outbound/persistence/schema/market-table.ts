import type {
	MarketType,
	SourceType,
} from "@trading-model/contracts/market-data.types";
import type { Pool, RowDataPacket } from "mysql2";
import type { MarketDataPage } from "../../../../domain/market-data.types";

/** Client-side bound of a batch upsert (`max_execution_time` covers SELECTs only); idempotent, so a cut is retried by the next cycle. */
const UPSERT_TIMEOUT_MS = 30_000;

/**
 * Build the batch upsert of a market table: one multi-row
 * `INSERT ... ON DUPLICATE KEY UPDATE`, each `update` column taking the new value.
 * `mapRow` returns the values in `columns` order.
 */
export function defineUpsert<Item>(spec: {
	table: string;
	columns: readonly string[];
	update: readonly string[];
	mapRow: (item: Item) => unknown[];
}): (db: Pool, data: Item[]) => Promise<void> {
	const sql = `
	INSERT INTO ${spec.table}
		(${spec.columns.join(", ")})
	VALUES ? AS new
	ON DUPLICATE KEY UPDATE
		${spec.update.map((col) => `${col} = new.${col}`).join(",\n\t\t")}
`;
	return async (db, data) => {
		if (!data.length) {
			return;
		}
		await db
			.promise()
			.query({ sql, timeout: UPSERT_TIMEOUT_MS }, [data.map(spec.mapRow)]);
	};
}

/** A `[from, to)` (ms) read of one series, at most `limit` rows. */
export interface SeriesWindow {
	symbol: string;
	market: MarketType;
	source: SourceType;
	from: number;
	to: number;
	limit: number;
}

/** Row of a paged read: `id` breaks ties of `timestamp` (ADR-0054). */
export interface PageRow extends RowDataPacket {
	id: number;
	timestamp: Date;
}

/**
 * Page of `table` rows (`columns`, a SQL select list) matching `filter` (SQL,
 * `?` bound to `params`), in (timestamp, id) order, `page.limit` rows at most.
 */
export async function pagedSelect<Row extends PageRow>(
	db: Pool,
	table: string,
	columns: string,
	filter: string,
	params: unknown[],
	page: MarketDataPage
): Promise<Row[]> {
	const where = [filter];
	const values = [...params];
	if (page.from !== undefined) {
		where.push("timestamp >= ?");
		values.push(new Date(page.from));
	}
	if (page.to !== undefined) {
		where.push("timestamp < ?");
		values.push(new Date(page.to));
	}
	if (page.after) {
		const at = new Date(page.after.timestamp);
		where.push("(timestamp > ? OR (timestamp = ? AND id > ?))");
		values.push(at, at, page.after.id);
	}
	const [rows] = await db
		.promise()
		.query<Row[]>(
			`SELECT ${columns} FROM ${table} WHERE ${where.join(" AND ")} ORDER BY timestamp, id LIMIT ?`,
			[...values, page.limit]
		);
	return rows;
}
