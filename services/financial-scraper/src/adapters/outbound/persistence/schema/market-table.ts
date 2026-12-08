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

export interface MarketDb {
	DATABASE: Pool;
	createDBConnection(): DBConnection;
}

/**
 * Build the batch upsert of a market table: one multi-row
 * `INSERT ... ON DUPLICATE KEY UPDATE`, each column outside `key` taking the new value.
 * `columns` maps each column, in statement order, to its value in an item.
 */
export function defineUpsert<Item>(
	table: string,
	key: readonly string[],
	columns: Record<string, (item: Item) => unknown>
): (db: Pool, data: Item[]) => Promise<void> {
	const names = Object.keys(columns);
	const update = names.filter((col) => !key.includes(col));
	const sql = `
	INSERT INTO ${table}
		(${names.join(", ")})
	VALUES ?
	ON DUPLICATE KEY UPDATE
		${update.map((col) => `${col} = VALUES(${col})`).join(",\n\t\t")}
`;
	const values = Object.values(columns);
	return async (db, data) => {
		if (!data.length) {
			return;
		}
		const rows = data.map((item) => values.map((value) => value(item)));
		await db.promise().query(sql, [rows]);
	};
}

type Ref = Table<DBConnection, string>[typeof tableOrViewRef];
type PagedTable = Table<DBConnection, string> & {
	timestamp: DateTimeValueSource<Ref, "required">;
	id: NumberValueSource<Ref, "required">;
};

function toDate(epochMs: number | undefined): Date | undefined {
	return epochMs === undefined ? undefined : new Date(epochMs);
}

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
			// `as never": the generic "Cols` cannot prove the two names are selected; they are in every SELECT
			.orderBy("timestamp" as never)
			.orderBy("id" as never)
			.limit(page.limit)
			.executeSelectMany()
	);
}
