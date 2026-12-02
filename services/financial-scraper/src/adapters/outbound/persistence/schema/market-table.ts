import type { Pool } from "mysql2";
import type { MySqlConnection } from "ts-sql-query/connections/MySqlConnection";
import type {
	BooleanValueSource,
	DateTimeValueSource,
	NumberValueSource,
} from "ts-sql-query/expressions/values";

import type { Table } from "ts-sql-query/Table";
import type { tableOrViewRef } from "ts-sql-query/utils/symbols";

import type { MarketDataPage } from "../../../../domain/market-data.types";

export type DBConnection = MySqlConnection<"DBConnection">;

/** MySQL access of the market tables: the pool, and query builder connections over it. */
export interface MarketDb {
	DATABASE: Pool;
	createDBConnection(): DBConnection;
}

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
	VALUES ?
	ON DUPLICATE KEY UPDATE
		${spec.update.map((col) => `${col} = VALUES(${col})`).join(",\n\t\t")}
`;
	return async (db, data) => {
		if (!data.length) {
			return;
		}
		await db.promise().query(sql, [data.map(spec.mapRow)]);
	};
}

type PagedTable = Table<DBConnection, string> & {
	timestamp: DateTimeValueSource<
		Table<DBConnection, string>[typeof tableOrViewRef],
		"required"
	>;
	id: NumberValueSource<
		Table<DBConnection, string>[typeof tableOrViewRef],
		"required"
	>;
};

function toDate(epochMs: number | undefined): Date | undefined {
	return epochMs === undefined ? undefined : new Date(epochMs);
}

/** Query on `table` narrowed by `filter`, the window and the (timestamp, id) cursor of `page`; the caller selects, orders and limits. */
function pagedQuery<Tbl extends PagedTable>(
	connect: () => DBConnection,
	table: Tbl,
	filter: BooleanValueSource<Tbl[typeof tableOrViewRef], "required">,
	page: MarketDataPage
) {
	const after = new Date(page.after?.timestamp ?? 0);
	return connect()
		.selectFrom(table)
		.where(filter)
		.and(table.timestamp.largeAsIfValue(toDate(page.from)))
		.and(table.timestamp.lessThanIfValue(toDate(page.to)))
		.and(
			table.timestamp
				.greaterThan(after)
				.or(
					table.timestamp
						.equals(after)
						.and(table.id.greaterThan(page.after?.id ?? 0))
				)
				.onlyWhen(page.after !== undefined)
		);
}

/** Page of `table` rows (`columns`) matching `filter`, in (timestamp, id) order, `page.limit` rows at most. */
export function pagedSelect<
	Tbl extends PagedTable,
	Cols extends Parameters<ReturnType<typeof pagedQuery<Tbl>>["select"]>[0],
>(
	connect: () => DBConnection,
	table: Tbl,
	columns: Cols,
	filter: BooleanValueSource<Tbl[typeof tableOrViewRef], "required">,
	page: MarketDataPage
) {
	return (
		pagedQuery(connect, table, filter, page)
			.select(columns)
			// `as never`: the generic `Cols` cannot prove the two names are selected; they are in every SELECT
			.orderBy("timestamp" as never)
			.orderBy("id" as never)
			.limit(page.limit)
			.executeSelectMany()
	);
}
