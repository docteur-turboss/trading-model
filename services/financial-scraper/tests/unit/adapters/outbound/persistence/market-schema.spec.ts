import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import {
	TradingSymbol,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";
import { MySqlConnection } from "ts-sql-query/connections/MySqlConnection";
import { MockQueryRunner } from "ts-sql-query/queryRunners/MockQueryRunner";
import {
	insertCandles,
	selectCandlesBy,
} from "../../../../../src/adapters/outbound/persistence/schema/candles.schema";
import type { DBConnection } from "../../../../../src/adapters/outbound/persistence/schema/market-table";
import { insertOrderBook } from "../../../../../src/adapters/outbound/persistence/schema/order-book.schema";
import {
	insertTicker,
	selectTickerBy,
} from "../../../../../src/adapters/outbound/persistence/schema/ticker24h.schema";
import type { MarketDataPage } from "../../../../../src/domain/market-data.types";

const query = jest.fn<(...args: any[]) => any>();
const db = { promise: () => ({ query }) } as never;

/** SQL and parameters the selects sent: the real query builder over a recording runner. */
const sent: Array<{ sql: string; params: unknown[] }> = [];
const runner = new MockQueryRunner((_type, sql, params) => {
	// Backticks dropped: MySQL quotes only some identifiers.
	sent.push({ sql: sql.replaceAll("`", ""), params: [...params] });
	return [];
});
class Connection extends MySqlConnection<"DBConnection"> {}
const connect = (): DBConnection => new Connection(runner);

const BTC = TradingSymbol.of("BTCUSDT");
const AT = UnixTimestamp.of(Date.UTC(2024, 0, 1));
const ITEM = {
	symbol: "BTCUSDT",
	market: "spot",
	source: "binance",
	timestamp: 1,
	closeTimestamp: 2,
	bids: new Set([
		{ price: 100.5, quantity: 2 },
		{ price: 100.25, quantity: 1 },
	]),
	asks: new Set(),
};
type Insert = (db: never, data: unknown[]) => Promise<void>;

beforeEach(() => {
	query.mockClear();
	sent.length = 0;
});

describe("market table upserts", () => {
	// Statements emitted before the shared upsert helper: ingestion dedup depends on them.
	it.each([
		[
			"candles",
			insertCandles,
			"INSERT INTO market_candles (symbol, market, source, interval_value, open, high, low, close, volume, trades, timestamp, close_timestamp) VALUES ? ON DUPLICATE KEY UPDATE open = VALUES(open), high = VALUES(high), low = VALUES(low), close = VALUES(close), volume = VALUES(volume), trades = VALUES(trades), close_timestamp = VALUES(close_timestamp)",
			12,
		],
		[
			"ticker",
			insertTicker,
			"INSERT INTO market_tickers (symbol, market, source, open, high, low, last, volume, timestamp, close_time) VALUES ? ON DUPLICATE KEY UPDATE open = VALUES(open), high = VALUES(high), low = VALUES(low), last = VALUES(last), volume = VALUES(volume), close_time = VALUES(close_time)",
			10,
		],
		[
			"orderBook",
			insertOrderBook,
			"INSERT INTO market_order_books (symbol, market, source, timestamp, bids, asks) VALUES ? ON DUPLICATE KEY UPDATE bids = VALUES(bids), asks = VALUES(asks)",
			6,
		],
	] as const)("%s emits the unchanged SQL", async (_n, insert, sql, width) => {
		await (insert as Insert)(db, [ITEM]);

		const [statement, [rows]] = query.mock.calls[0];
		expect(statement.replace(/\s+/g, " ").trim()).toBe(sql);
		expect(rows[0]).toHaveLength(width);
	});

	// ADR-0053
	it("stores order book levels as [price, quantity] pairs in order", async () => {
		await (insertOrderBook as Insert)(db, [ITEM]);

		const levels = "[[100.5,2],[100.25,1]]";
		expect(query.mock.calls[0][1]).toEqual([
			[["BTCUSDT", "spot", "binance", new Date(1), levels, "[]"]],
		]);
	});

	it("skips the query on empty input", async () => {
		await insertTicker(db, []);
		expect(query).not.toHaveBeenCalled();
	});
});

describe("paged market selects", () => {
	it.each([
		[
			"market_candles",
			"symbol = ?",
			(page: MarketDataPage) => selectCandlesBy.symbol(connect, BTC, page),
		],
		[
			"market_candles",
			"timestamp > ?",
			(page: MarketDataPage) =>
				selectCandlesBy.timestamp.after(connect, AT, page),
		],
		[
			"market_tickers",
			"symbol = ?",
			(page: MarketDataPage) => selectTickerBy.symbol(connect, BTC, page),
		],
		[
			"market_tickers",
			"timestamp <= ?",
			(page: MarketDataPage) => selectTickerBy.at(connect, AT, page),
		],
	])(
		"pages %s on %s by (timestamp, id), limit applied",
		async (table, predicate, select) => {
			expect(await select({ limit: 3 })).toEqual([]);

			const [{ sql, params }] = sent;
			expect(sql).toContain(`from ${table}`);
			expect(sql).toContain(predicate);
			expect(sql).toMatch(/order by timestamp, id limit \?$/);
			expect(params.at(-1)).toBe(3);
		}
	);

	it.each([
		["candles", selectCandlesBy.symbol],
		["tickers", selectTickerBy.symbol],
	])("adds the window and the cursor of the page (%s)", async (_n, select) => {
		await select(connect, BTC, {
			limit: 10,
			after: { timestamp: 5000, id: 7 },
			from: 1000,
			to: 9000,
		});

		const [{ sql, params }] = sent;
		expect(sql).toContain("timestamp >= ?");
		expect(sql).toContain("timestamp < ?");
		expect(sql).toContain("(timestamp > ? or (timestamp = ? and id > ?))");
		expect(params).toEqual(
			expect.arrayContaining([
				new Date(1000),
				new Date(9000),
				new Date(5000),
				7,
				10,
			])
		);
	});
});
