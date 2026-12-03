import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";
import {
	CandleInterval,
	MarketType,
	SourceType,
} from "@trading-model/contracts/market-data.types";
import type { Signal } from "@trading-model/contracts/wire/signals";
import {
	DataSource,
	NonNegativeInt,
	Price,
	TradingSymbol,
	UnixTimestamp,
	Volume,
} from "@trading-model/primitives/primitives";
import { createConnection } from "mysql2/promise";
import {
	insertCandles,
	lastCandle,
	selectCandlesBy,
	selectLatestClosedCandles,
} from "../../src/adapters/outbound/persistence/schema/candles.schema";
import {
	insertOrderBook,
	selectOrderBooks,
} from "../../src/adapters/outbound/persistence/schema/order-book.schema";
import {
	insertTicker,
	selectTickerBy,
} from "../../src/adapters/outbound/persistence/schema/ticker24h.schema";
import { createMySqlSignalStore } from "../../src/adapters/outbound/persistence/signal-store";
import { createDBConnection, DATABASE } from "../../src/config/db";
import type {
	CandleData,
	OrderBookData,
	TickerData,
} from "../../src/domain/market-data.types";
import { createMigrateRunner } from "./migrate-runner";

const MySqlSignalStore = createMySqlSignalStore(DATABASE);
const MIGRATIONS_DIR = join(__dirname, "../../../../scripts/migrations");
const SYMBOL = TradingSymbol.of("BTCUSDT");
/** One page large enough for every case that is not about paging. */
const PAGE = { limit: 100 };
const T0 = UnixTimestamp.of(Date.UTC(2026, 0, 2, 3, 4, 5, 678));

const MIGRATION_IDS = readdirSync(MIGRATIONS_DIR)
	.filter((file) => file.endsWith(".up.sql"))
	.map((file) => file.replace(/\.up\.sql$/, ""))
	.sort((a, b) => a.localeCompare(b));

const runner = createMigrateRunner(MIGRATIONS_DIR);
const migrate = runner.run;

async function appliedMigrations(): Promise<string[]> {
	const [rows] = await DATABASE.promise().query(
		"SELECT id FROM _migrations ORDER BY id"
	);
	return (rows as { id: string }[]).map((row) => row.id);
}

async function runMigrations(files: string[]): Promise<void> {
	const connection = await createConnection({
		uri: process.env.TEST_MYSQL_URI,
		multipleStatements: true,
	});
	try {
		for (const file of files) {
			await connection
				.query(readFileSync(join(MIGRATIONS_DIR, file), "utf8"))
				.catch((err: Error) => {
					throw new Error(`${file}: ${err.message}`);
				});
		}
	} finally {
		await connection.end();
	}
}

function candle(overrides: Partial<CandleData> = {}): CandleData {
	return {
		symbol: SYMBOL,
		market: MarketType.Crypto,
		source: SourceType.Binance,
		interval: CandleInterval.Min1,
		open: Price.of(100.5),
		high: Price.of(110.25),
		low: Price.of(99.125),
		close: Price.of(105.0625),
		volume: Volume.of(12.5),
		trades: NonNegativeInt.of(42),
		timestamp: T0,
		closeTimestamp: UnixTimestamp.of(T0 + 59_999),
		...overrides,
	};
}

function ticker(overrides: Partial<TickerData> = {}): TickerData {
	return {
		symbol: SYMBOL,
		market: MarketType.Crypto,
		source: SourceType.Binance,
		open: Price.of(100.5),
		high: Price.of(110.25),
		low: Price.of(99.125),
		last: Price.of(105.0625),
		volume: Volume.of(1234.5),
		timestamp: T0,
		closeTimestamp: UnixTimestamp.of(T0 + 86_399_999),
		...overrides,
	};
}

function orderBook(overrides: Partial<OrderBookData> = {}): OrderBookData {
	return {
		symbol: SYMBOL,
		market: MarketType.Crypto,
		source: SourceType.Binance,
		bids: new Set([
			{ price: Price.of(100.5), quantity: Volume.of(2) },
			{ price: Price.of(100.25), quantity: Volume.of(0.125) },
		]),
		asks: new Set([{ price: Price.of(100.75), quantity: Volume.of(1.5) }]),
		timestamp: T0,
		...overrides,
	};
}

async function count(table: string): Promise<number> {
	const [rows] = await DATABASE.promise().query(
		`SELECT COUNT(*) AS n FROM ${table}`
	);
	return (rows as { n: number }[])[0].n;
}

async function tables(): Promise<string[]> {
	const [rows] = await DATABASE.promise().query(
		"SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY name"
	);
	return (rows as { name: string }[]).map((row) => row.name);
}

beforeAll(() => {
	migrate("up");
});

beforeEach(async () => {
	for (const table of [
		"market_candles",
		"market_trades",
		"market_tickers",
		"market_order_books",
		"signals",
	]) {
		await DATABASE.promise().query(`DELETE FROM ${table}`);
	}
});

afterAll(async () => {
	await DATABASE.promise().end();
	runner.cleanup();
});

describe("scripts/migrate.mjs — real MySQL", () => {
	const ALL_TABLES = [
		"_migration_steps",
		"_migrations",
		"market_candles",
		"market_order_books",
		"market_tickers",
		"market_trades",
		"signal_documents",
		"signals",
	];

	it("should roll back the newest migrations first and re-apply them", async () => {
		await expect(appliedMigrations()).resolves.toEqual(MIGRATION_IDS);
		await expect(tables()).resolves.toEqual(ALL_TABLES);

		// 014 (signal_documents), 013 (cursors, down recreates them), 012 (trades id, down is a no-op), 010 (index), 009 (signals.area), 008 (market_order_books).
		migrate("down", "6");
		await expect(appliedMigrations()).resolves.toEqual(
			MIGRATION_IDS.slice(0, -6)
		);
		await expect(tables()).resolves.toEqual(
			[
				...ALL_TABLES.filter(
					(table) =>
						table !== "market_order_books" && table !== "signal_documents"
				),
				"market_publish_cursors",
			].sort()
		);

		migrate("up");
		await expect(appliedMigrations()).resolves.toEqual(MIGRATION_IDS);
		await expect(tables()).resolves.toEqual(ALL_TABLES);

		// Oldest first, initial_schema would drop the tables the next down needs.
		migrate("down", "all");
		await expect(appliedMigrations()).resolves.toEqual([]);
		await expect(tables()).resolves.toEqual([
			"_migration_steps",
			"_migrations",
		]);

		migrate("up");
		await expect(appliedMigrations()).resolves.toEqual(MIGRATION_IDS);
		await expect(tables()).resolves.toEqual(ALL_TABLES);
	});
});

describe("004_fix_market_data_primary_keys — real MySQL", () => {
	const PK_MIGRATION = "004_fix_market_data_primary_keys";

	it("should keep the last copy of each duplicated row from the old keys", async () => {
		await runMigrations([`${PK_MIGRATION}.down.sql`]);
		const db = DATABASE.promise();
		for (const close of [101, 102, 103]) {
			await db.query(
				`INSERT INTO market_candles (symbol, market, source, interval_value, open, high, low, close, volume, timestamp, close_timestamp)
				 VALUES ('BTCUSDT', 'crypto', 'binance', '1m', 100, 110, 90, ?, 1, '2026-01-02 03:04:00.000', '2026-01-02 03:04:59.999')`,
				[close]
			);
		}
		for (const last of [101, 102]) {
			await db.query(
				`INSERT INTO market_tickers (symbol, market, source, open, high, low, last, volume, timestamp, close_time)
				 VALUES ('BTCUSDT', 'crypto', 'binance', 100, 110, 90, ?, 1, '2026-01-02 03:04:00.000', '2026-01-03 03:03:59.999')`,
				[last]
			);
		}

		await runMigrations([`${PK_MIGRATION}.up.sql`]);

		await expect(count("market_candles")).resolves.toBe(1);
		await expect(count("market_tickers")).resolves.toBe(1);
		const [candles] = await db.query("SELECT close FROM market_candles");
		expect(Number((candles as { close: string }[])[0].close)).toBe(103);
		const [tickers] = await db.query("SELECT last FROM market_tickers");
		expect(Number((tickers as { last: string }[])[0].last)).toBe(102);
	});
});

describe("market_candles — real MySQL", () => {
	it("should round-trip a candle with its millisecond timestamps", async () => {
		await insertCandles(DATABASE, [candle()]);

		const [row] = await selectCandlesBy.symbol(
			createDBConnection,
			SYMBOL,
			PAGE
		);

		expect(row).toMatchObject({
			symbol: SYMBOL,
			market: MarketType.Crypto,
			source: SourceType.Binance,
			interval: CandleInterval.Min1,
			open: 100.5,
			high: 110.25,
			low: 99.125,
			close: 105.0625,
			volume: 12.5,
			trades: 42,
		});
		expect(row.timestamp.getTime()).toBe(T0);
		expect(row.closeTimestamp.getTime()).toBe(T0 + 59_999);
	});

	it("should store the candle timestamp as UTC whatever the process TZ", async () => {
		await insertCandles(DATABASE, [candle()]);

		// Raw value: a pool round trip alone cannot tell UTC from the process TZ.
		const [rows] = await DATABASE.promise().query(
			"SELECT CAST(timestamp AS CHAR) AS ts FROM market_candles"
		);
		expect((rows as { ts: string }[])[0].ts).toBe("2026-01-02 03:04:05.678");
	});

	it("should update a re-fetched candle in place instead of duplicating it", async () => {
		await insertCandles(DATABASE, [candle()]);

		await insertCandles(DATABASE, [
			candle({ close: Price.of(107), volume: Volume.of(20) }),
		]);

		await expect(count("market_candles")).resolves.toBe(1);
		const [row] = await selectCandlesBy.symbol(
			createDBConnection,
			SYMBOL,
			PAGE
		);
		expect(row).toMatchObject({ close: 107, volume: 20 });
	});

	it("should keep candles of different intervals or sources apart", async () => {
		await insertCandles(DATABASE, [
			candle(),
			candle({ interval: CandleInterval.Min5 }),
			candle({ source: SourceType.Nyse }),
		]);

		await expect(count("market_candles")).resolves.toBe(3);
		const [nyse] = await DATABASE.promise().query(
			"SELECT 1 FROM market_candles WHERE source = 'nyse'"
		);
		expect(nyse).toHaveLength(1);
	});

	it("should store a candle without a trade count", async () => {
		await insertCandles(DATABASE, [candle({ trades: undefined })]);

		const [row] = await selectCandlesBy.symbol(
			createDBConnection,
			SYMBOL,
			PAGE
		);

		expect(row.trades).toBeUndefined();
	});

	it("should select candles strictly after a timestamp", async () => {
		await insertCandles(DATABASE, [
			candle(),
			candle({ timestamp: UnixTimestamp.of(T0 + 60_000) }),
		]);

		await expect(
			selectCandlesBy.timestamp.after(createDBConnection, T0, PAGE)
		).resolves.toHaveLength(1);
	});
});

describe("market_trades migration — real MySQL (table kept until its removal release)", () => {
	it("should move INT trades into the BIGINT table in batches, keeping their ids (issue #2377)", async () => {
		const db = DATABASE.promise();
		// Undo 012 (INT to BIGINT) and every migration after it.
		migrate(
			"down",
			String(
				MIGRATION_IDS.length -
					MIGRATION_IDS.findIndex((id) => id.startsWith("012_"))
			)
		);
		await db.query(
			"ALTER TABLE market_trades MODIFY COLUMN id INT NOT NULL AUTO_INCREMENT, AUTO_INCREMENT = 1"
		);
		// More rows than one batch of the migration (20 000).
		await db.query(
			`INSERT /*+ SET_VAR(cte_max_recursion_depth = 50000) */ INTO market_trades (symbol, market, source, trade_id, price, quantity, side, timestamp)
			 WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 45000)
			 SELECT 'BTCUSDT', 'crypto', 'binance', i, 1, 1, 'buy', '2026-01-02 03:04:05' + INTERVAL i SECOND FROM n`
		);

		migrate("up");

		await expect(appliedMigrations()).resolves.toEqual(MIGRATION_IDS);
		const [[ids]] = (await db.query(
			"SELECT COUNT(*) AS n, COUNT(DISTINCT id) AS distinctIds, SUM(id = trade_id) AS kept FROM market_trades"
		)) as unknown as [{ n: number; distinctIds: number; kept: string }[]];
		expect(ids).toEqual({ n: 45000, distinctIds: 45000, kept: "45000" });
		const [[column]] = (await db.query(
			"SELECT COLUMN_TYPE AS type FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'market_trades' AND column_name = 'id'"
		)) as unknown as [{ type: string }[]];
		expect(column.type).toBe("bigint unsigned");
		await expect(tables()).resolves.not.toContain("market_trades_old");
		await db.query(
			"INSERT INTO market_trades (symbol, market, source, trade_id, price, quantity, side, timestamp) VALUES ('BTCUSDT', 'crypto', 'binance', 77, 1, 1, 'buy', ?)",
			[new Date(T0)]
		);
		const [[latest]] = (await db.query(
			"SELECT id FROM market_trades WHERE trade_id = 77 AND timestamp = ?",
			[new Date(T0)]
		)) as unknown as [{ id: number }[]];
		expect(latest.id).toBeGreaterThan(45000);
	});
});

describe("market_tickers — real MySQL", () => {
	it("should answer an instant with the latest ticker of each symbol at or before it", async () => {
		const eth = TradingSymbol.of("ETHUSDT");
		const at = (ms: number) => UnixTimestamp.of(T0 + ms);
		await insertTicker(DATABASE, [
			ticker({ timestamp: at(-2000) }),
			ticker({ timestamp: at(-1000) }),
			ticker({ timestamp: at(1000) }),
			ticker({ symbol: eth, timestamp: at(-3000) }),
		]);

		const rows = await selectTickerBy.at(createDBConnection, T0, PAGE);

		expect(rows.map((r) => [r.symbol, r.timestamp.getTime()])).toEqual([
			[eth, at(-3000)],
			[SYMBOL, at(-1000)],
		]);
	});

	it("should upsert a 24h ticker on its business key", async () => {
		await insertTicker(DATABASE, [ticker()]);

		await insertTicker(DATABASE, [ticker({ last: Price.of(108) })]);

		await expect(count("market_tickers")).resolves.toBe(1);
		const [row] = await selectTickerBy.at(createDBConnection, T0, PAGE);
		expect(row).toMatchObject({ last: 108, volume: 1234.5 });
		expect(row.closeTimestamp.getTime()).toBe(T0 + 86_399_999);
	});

	it("should insert a whole batch atomically", async () => {
		await expect(
			insertTicker(DATABASE, [
				ticker(),
				ticker({ symbol: "X".repeat(33) as never }),
			])
		).rejects.toThrow();

		await expect(count("market_tickers")).resolves.toBe(0);
	});
});

describe("market_order_books — real MySQL (ADR-0053)", () => {
	async function rows() {
		const [result] = await DATABASE.promise().query(
			"SELECT symbol, timestamp, bids, asks FROM market_order_books ORDER BY timestamp"
		);
		return result as {
			symbol: string;
			timestamp: Date;
			bids: number[][];
			asks: number[][];
		}[];
	}

	it("should keep every level of a snapshot, best first, with its millisecond timestamp", async () => {
		await insertOrderBook(DATABASE, [orderBook()]);

		const [row] = await rows();

		expect(row.symbol).toBe(SYMBOL);
		expect(row.timestamp.getTime()).toBe(T0);
		expect(row.bids).toEqual([
			[100.5, 2],
			[100.25, 0.125],
		]);
		expect(row.asks).toEqual([[100.75, 1.5]]);
	});

	it("should keep one row per snapshot, and overwrite a replayed one", async () => {
		await insertOrderBook(DATABASE, [
			orderBook(),
			orderBook({ timestamp: UnixTimestamp.of(T0 + 60_000) }),
		]);

		await insertOrderBook(DATABASE, [orderBook({ asks: new Set() })]);

		await expect(count("market_order_books")).resolves.toBe(2);
		expect((await rows())[0].asks).toEqual([]);
	});

	it("should replay the snapshots of a symbol of one source in a range, oldest first", async () => {
		await insertOrderBook(DATABASE, [
			orderBook({ timestamp: UnixTimestamp.of(T0 + 60_000) }),
			orderBook(),
			orderBook({ source: SourceType.Nyse, asks: new Set() }),
		]);

		const books = await selectOrderBooks(
			DATABASE,
			SYMBOL,
			MarketType.Crypto,
			SourceType.Binance,
			T0,
			T0 + 60_000,
			10
		);

		expect(books).toEqual([
			{
				symbol: SYMBOL,
				market: MarketType.Crypto,
				source: SourceType.Binance,
				timestamp: T0,
				bids: [
					[100.5, 2],
					[100.25, 0.125],
				],
				asks: [[100.75, 1.5]],
			},
		]);
	});
});

describe("lastCandle — real MySQL", () => {
	const SERIES = {
		source: DataSource.Binance,
		symbol: SYMBOL,
		interval: CandleInterval.Min1,
	};
	const minute = (index: number) => UnixTimestamp.of(T0 + index * 60_000);
	const candleOf = (index: number) =>
		candle({
			timestamp: minute(index),
			closeTimestamp: UnixTimestamp.of(minute(index) + 59_999),
		});

	it("should read the newest candle of the series", async () => {
		await expect(lastCandle(DATABASE, SERIES)).resolves.toBeUndefined();
		await insertCandles(DATABASE, [candleOf(2), candleOf(0)]);
		await insertCandles(DATABASE, [
			candle({ symbol: TradingSymbol.of("ETHUSDT"), timestamp: minute(9) }),
		]);

		await expect(lastCandle(DATABASE, SERIES)).resolves.toEqual({
			openTime: minute(2),
			close: candleOf(2).close,
		});
	});
});

describe("selectLatestClosedCandles — real MySQL", () => {
	const ETH = TradingSymbol.of("ETHUSDT");
	const at = (minutes: number) => UnixTimestamp.of(T0 + minutes * 60_000);
	const closed = (minutes: number, overrides: Partial<CandleData> = {}) =>
		candle({
			timestamp: at(minutes),
			closeTimestamp: UnixTimestamp.of(at(minutes) + 59_999),
			...overrides,
		});

	it("should return one newest closed row per symbol, the highest id on a tie", async () => {
		await insertCandles(DATABASE, [
			closed(0, { close: Price.of(1) }),
			closed(5, { close: Price.of(2) }),
			closed(9, { close: Price.of(3) }),
			closed(5, { close: Price.of(4), interval: CandleInterval.Min5 }),
			closed(2, { symbol: ETH, close: Price.of(7) }),
		]);

		const rows = await selectLatestClosedCandles(
			DATABASE,
			[SYMBOL, ETH],
			new Date(at(7))
		);

		expect(rows.map((row) => [row.symbol, row.close]).sort()).toEqual([
			["BTCUSDT", 4],
			["ETHUSDT", 7],
		]);
	});

	it("should filter on the interval and the source, and widen the window to 3 bars of the interval (issue #2804)", async () => {
		const now = new Date(at(0) + 20 * 3_600_000);
		await insertCandles(DATABASE, [
			closed(1199, { close: Price.of(1) }),
			closed(1195, { close: Price.of(2), interval: CandleInterval.Min5 }),
			closed(1198, { close: Price.of(3), source: SourceType.Nyse }),
			candle({
				close: Price.of(9),
				interval: CandleInterval.D1,
				timestamp: UnixTimestamp.of(now.getTime() - 44 * 3_600_000),
				closeTimestamp: UnixTimestamp.of(now.getTime() - 20 * 3_600_000),
			}),
		]);
		const close = async (
			filter: Parameters<typeof selectLatestClosedCandles>[3]
		) =>
			(await selectLatestClosedCandles(DATABASE, [SYMBOL], now, filter)).map(
				(r) => r.close
			);

		await expect(close({ interval: CandleInterval.Min5 })).resolves.toEqual([
			2,
		]);
		await expect(close({ source: SourceType.Nyse })).resolves.toEqual([3]);
		await expect(close({ interval: CandleInterval.D1 })).resolves.toEqual([9]);
		await expect(close(undefined)).resolves.toEqual([1]);
	});

	it("should read an index range per symbol, without dependent subquery or table scan, before index-build (issue #2592)", async () => {
		const db = DATABASE.promise();
		// Enough history that the optimizer weighs a scan of the symbol against the bounded range.
		await db.query(
			`INSERT /*+ SET_VAR(cte_max_recursion_depth = 20000) */ INTO market_candles (symbol, market, source, interval_value, open, high, low, close, volume, timestamp, close_timestamp)
			 WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
			 SELECT ELT(1 + i % 2, 'BTCUSDT', 'ETHUSDT'), 'crypto', 'binance', '1m', 1, 1, 1, 1, 1, '2026-01-01' + INTERVAL i MINUTE, '2026-01-01' + INTERVAL i + 1 MINUTE FROM n`
		);
		await db.query("ANALYZE TABLE market_candles");
		const query = jest.spyOn(DATABASE, "query");

		const rows = await selectLatestClosedCandles(
			DATABASE,
			[SYMBOL, ETH],
			new Date(Date.UTC(2026, 0, 14))
		);

		expect(rows).toHaveLength(2);
		const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
		query.mockRestore();
		const [plan] = (await db.query(`EXPLAIN ${sql}`, params)) as unknown as [
			{ select_type: string; type: string }[],
		];
		// Not DELETE: its unpurged rows and these statistics would skew the later plan specs.
		await db.query("TRUNCATE TABLE market_candles");
		expect(plan).toHaveLength(2);
		for (const step of plan) {
			expect(step.select_type).not.toBe("DEPENDENT SUBQUERY");
			expect(step.type).not.toBe("ALL");
		}
	});
	it("should read only the rows of the 7-day window of candles after a date (issue #2721)", async () => {
		const db = DATABASE.promise();
		// One candle every 10 minutes for 139 days: a 7-day window holds 5% of the table.
		await db.query(
			`INSERT /*+ SET_VAR(cte_max_recursion_depth = 20000) */ INTO market_candles (symbol, market, source, interval_value, open, high, low, close, volume, timestamp, close_timestamp)
			 WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
			 SELECT 'BTCUSDT', 'crypto', 'binance', '1m', 1, 1, 1, 1, 1, '2026-01-01' + INTERVAL i * 10 MINUTE, '2026-01-01' + INTERVAL i * 10 + 1 MINUTE FROM n`
		);
		await db.query("ANALYZE TABLE market_candles");
		const from = UnixTimestamp.of(Date.UTC(2026, 0, 1));
		const to = from + 7 * 24 * 3600 * 1000;

		const rows = await selectCandlesBy.timestamp.after(
			createDBConnection,
			from,
			{
				limit: 100,
				to,
			}
		);

		expect(rows).toHaveLength(100);
		// Same predicate and order as the query builder emits for that call.
		const [plan] = (await db.query(
			"EXPLAIN SELECT * FROM market_candles WHERE timestamp > ? AND timestamp < ? ORDER BY timestamp, id LIMIT 101",
			[new Date(from), new Date(to)]
		)) as unknown as [{ type: string; rows: number }[]];
		await db.query("TRUNCATE TABLE market_candles");
		expect(plan[0]?.type).toBe("range");
		expect(plan[0]?.rows).toBeLessThan(2000);
	});
});

describe("signals — real MySQL", () => {
	const OBSERVED = Date.UTC(2026, 10, 3, 12, 0, 0, 125);

	const PAYLOAD = {
		metric: "pageviews",
		value: 3751,
		unit: "views",
		platform: "en.wikipedia",
		topic: "Bitcoin",
		period: { start: "2026-11-02", end: "2026-11-02" },
		details: { revised: false, note: null },
	};

	function signal(overrides: Partial<Signal> = {}): Signal {
		return {
			id: "1".repeat(64),
			schemaVersion: 1,
			sourceId: "wikipedia-pageviews",
			dimension: "social",
			assetId: "BTC",
			sector: null,
			area: null,
			observedAt: new Date(OBSERVED).toISOString(),
			ingestedAt: new Date(OBSERVED + 3000).toISOString(),
			confidenceScore: 0.3,
			payload: PAYLOAD,
			...overrides,
		} as Signal;
	}

	/** The asset BTC, sector crypto, its social dimension, over the day of OBSERVED. */
	function findBtc(limit = 100) {
		return MySqlSignalStore.findForAsset({
			assetId: "BTC",
			sector: "crypto",
			areas: ["EA"],
			dimensions: ["social"],
			from: Date.UTC(2026, 10, 3),
			to: Date.UTC(2026, 10, 4),
			limit,
		});
	}

	it("should round-trip a signal with its millisecond instants and payload", async () => {
		await MySqlSignalStore.save([signal()]);

		await expect(findBtc()).resolves.toEqual([signal()]);
	});

	it("should give the newest ingested and observed instants of each source", async () => {
		await MySqlSignalStore.save([
			signal(),
			signal({
				id: "9".repeat(64),
				observedAt: new Date(OBSERVED + 1000).toISOString(),
			}),
		]);

		await expect(MySqlSignalStore.newestBySource()).resolves.toEqual(
			new Map([
				[
					"wikipedia-pageviews",
					{ ingestedAt: OBSERVED + 3000, observedAt: OBSERVED + 1000 },
				],
			])
		);
	});

	it("should store a replayed signal once and keep its first value", async () => {
		await MySqlSignalStore.save([signal()]);
		await MySqlSignalStore.save([
			signal({ payload: { ...PAYLOAD, value: 1 } }),
			signal(),
		]);

		await expect(count("signals")).resolves.toBe(1);
		await expect(findBtc()).resolves.toEqual([signal()]);
	});

	it("should replace the stored value of a restated source and keep the first one otherwise", async () => {
		const second = signal({ payload: { ...PAYLOAD, value: 1 } });
		await MySqlSignalStore.save([signal()], true);
		await MySqlSignalStore.save([second], true);

		await expect(count("signals")).resolves.toBe(1);
		await expect(findBtc()).resolves.toEqual([second]);
	});

	it("should leave out the dimensions that do not apply to the asset", async () => {
		await MySqlSignalStore.save([
			signal({
				id: "8".repeat(64),
				dimension: "contextual",
			} as Partial<Signal>),
		]);

		await expect(findBtc()).resolves.toEqual([]);
	});

	it("should answer the asset's and its sector's signals of the window, oldest first", async () => {
		const at = (ms: number) => new Date(ms).toISOString();
		await MySqlSignalStore.save([
			signal({ id: "2".repeat(64), observedAt: at(OBSERVED + 60_000) }),
			signal({ id: "3".repeat(64), assetId: null, sector: "crypto" }),
			signal({ id: "4".repeat(64), assetId: "ETH" }),
			signal({ id: "5".repeat(64), assetId: null, sector: "agriculture" }),
			signal({ id: "9".repeat(64), assetId: null, area: "EA" }),
			signal({ id: "a".repeat(64), assetId: null, area: "US" }),
			// [from, to): the end of the window is out, its start in.
			signal({ id: "6".repeat(64), observedAt: at(Date.UTC(2026, 10, 4)) }),
			signal({ id: "7".repeat(64), observedAt: at(Date.UTC(2026, 10, 3)) }),
		]);

		const ids = (await findBtc()).map((s) => s.id[0]);

		expect(ids).toEqual(["7", "3", "9", "2"]);
		await expect(findBtc(2)).resolves.toHaveLength(2);
	});

	it("should read each subject by its own index (issue #3422)", async () => {
		await MySqlSignalStore.save([
			signal(),
			signal({ id: "3".repeat(64), assetId: null, sector: "crypto" }),
			signal({ id: "9".repeat(64), assetId: null, area: "EA" }),
		]);
		const query = jest.spyOn(DATABASE, "query");
		await findBtc();
		const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
		query.mockRestore();

		const [plan] = (await DATABASE.promise().query(
			`EXPLAIN ${sql}`,
			params
		)) as unknown as [{ table: string; key: string | null }[]];

		expect(
			plan.filter((step) => step.table === "signals").map((step) => step.key)
		).toEqual([
			"idx_signals_asset_observed",
			"idx_signals_sector_observed",
			"idx_signals_area_observed",
		]);
	});

	// Temporary probe (issue #3422): removed by the next commit.
	it("TEMP prints the plans before and after", async () => {
		const connection = await createConnection({
			uri: process.env.TEST_MYSQL_URI,
		});
		await connection.query("SET SESSION cte_max_recursion_depth = 300000");
		// 200k rows over 365 days: 70 % asset (50 assets), 15 % sector (10), 15 % area (4).
		await connection.query(`INSERT INTO signals (id, schema_version, source_id, dimension, asset_id, sector, area, observed_at, ingested_at, confidence_score, payload)
			WITH RECURSIVE seq (n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM seq WHERE n < 199999),
			r AS (SELECT n, CRC32(CONCAT('k', n)) % 100 AS kind, CRC32(CONCAT('s', n)) AS s, CRC32(CONCAT('t', n)) % 31536000 AS t, CRC32(CONCAT('d', n)) % 5 AS d FROM seq)
			SELECT SHA2(n, 256), 1, 'probe', ELT(d + 1, 'market', 'fundamental', 'macro', 'social', 'contextual'),
				IF(kind < 70, IF(s % 50 = 0, 'BTC', CONCAT('A', s % 50)), NULL),
				IF(kind >= 70 AND kind < 85, IF(s % 10 = 0, 'crypto', CONCAT('S', s % 10)), NULL),
				IF(kind >= 85, ELT(s % 4 + 1, 'EA', 'US', 'CN', 'JP'), NULL),
				TIMESTAMP('2026-01-01') + INTERVAL t SECOND, TIMESTAMP('2027-01-01'), 0.5,
				JSON_OBJECT('metric', 'pageviews', 'value', n)
			FROM r`);
		await connection.query("ANALYZE TABLE signals");
		await connection.end();

		const run = async (
			sql: string,
			params: unknown[]
		): Promise<Record<string, unknown>[]> =>
			(await DATABASE.promise().query(sql, params))[0] as unknown as Record<
				string,
				unknown
			>[];
		const [counts] = await run(
			"SELECT COUNT(*) total, SUM(asset_id = 'BTC') btc, SUM(sector = 'crypto') crypto, SUM(area = 'EA') ea FROM signals",
			[]
		);
		const out = [`rows ${JSON.stringify(counts)}`];
		const dimensions = [
			"market",
			"fundamental",
			"macro",
			"social",
			"contextual",
		];
		const oldSql = `SELECT id FROM signals
			WHERE (asset_id = ? OR (asset_id IS NULL AND sector = ?) OR area IN (?))
				AND dimension IN (?) AND (? IS NULL OR source_id = ?)
				AND (? IS NULL OR JSON_UNQUOTE(JSON_EXTRACT(payload, '$.metric')) = ?)
				AND observed_at >= ? AND observed_at < ?
			ORDER BY observed_at, id LIMIT ?`;
		for (const days of [1, 30, 365]) {
			const from = Date.UTC(2026, 0, 1);
			const to = from + days * 86_400_000;
			const query = jest.spyOn(DATABASE, "query");
			const after = await MySqlSignalStore.findForAsset({
				assetId: "BTC",
				sector: "crypto",
				areas: ["EA"],
				dimensions: dimensions as Signal["dimension"][],
				from,
				to,
				limit: 5001,
			});
			const [sql, params] = query.mock.calls[0] as unknown as [
				string,
				unknown[],
			];
			query.mockRestore();
			const oldParams = [
				"BTC",
				"crypto",
				["EA"],
				dimensions,
				null,
				null,
				null,
				null,
				new Date(from),
				new Date(to),
				5001,
			];
			const before = await run(oldSql, oldParams);
			expect(after.map((s) => s.id)).toEqual(before.map((s) => s.id));
			for (const [label, text, values] of [
				["BEFORE", oldSql, oldParams],
				["AFTER", sql, params],
				[
					"AFTER without FORCE INDEX",
					sql.replace(/FORCE INDEX \(\w+\)/g, ""),
					params,
				],
			] as const) {
				const [plan] = await run(`EXPLAIN ANALYZE ${text}`, [...values]);
				out.push(
					`=== window ${days}d, ${before.length} signals, ${label}\n${String(plan.EXPLAIN)}`
				);
			}
		}
		process.stdout.write(`PLANS\n${out.join("\n")}\nPLANS END\n`);
		await DATABASE.promise().query("TRUNCATE TABLE signals");
	}, 300_000);

	it("should refuse a row on two subjects or none", async () => {
		await expect(
			MySqlSignalStore.save([signal({ assetId: null })])
		).rejects.toThrow(/chk_signals_one_subject/);
		await expect(
			MySqlSignalStore.save([signal({ area: "EA" })])
		).rejects.toThrow(/chk_signals_one_subject/);
		await expect(
			MySqlSignalStore.save([signal({ sector: "crypto" })])
		).rejects.toThrow(/chk_signals_one_subject/);
	});
});

describe("timestamp queries — real MySQL (issue #555)", () => {
	const CASES = [
		["market_candles", "idx_candles_timestamp"],
		["market_trades", "idx_trades_timestamp"],
		["market_tickers", "idx_tickers_timestamp"],
		["market_order_books", "idx_order_books_timestamp"],
	] as const;

	it.each(
		CASES.flatMap(([table, index]) =>
			(["=", ">", "<"] as const).map((op) => [table, index, op] as const)
		)
	)(
		"should offer %s the index %s for timestamp %s ?",
		async (table, index, op) => {
			const [plan] = await DATABASE.promise().query(
				`EXPLAIN FORMAT=TRADITIONAL SELECT * FROM \`${table}\` WHERE \`timestamp\` ${op} ?`,
				[new Date(T0)]
			);
			const [row] = plan as { possible_keys: string | null }[];
			// possible_keys, not the chosen key: on a near-empty table the optimizer may scan.
			expect(row.possible_keys?.split(",")).toContain(index);
		}
	);
});

describe("index-build — paged symbol reads (ADR-0088)", () => {
	const TABLES = ["market_candles", "market_trades", "market_tickers"];

	async function explain(table: string) {
		const [rows] = await DATABASE.promise().query(
			`EXPLAIN SELECT * FROM ${table} WHERE symbol = 'BTCUSDT' ORDER BY timestamp, id LIMIT 100`
		);
		return (rows as { key: string; Extra: string }[])[0];
	}

	it("should serve a symbol page from the index without filesort, and be idempotent", async () => {
		migrate("index-build");
		migrate("index-build");

		for (const table of TABLES) {
			const plan = await explain(table);
			expect(plan.key).toMatch(/^idx_\w+_symbol_ts$/);
			expect(plan.Extra ?? "").not.toContain("filesort");
			const [redundant] = await DATABASE.promise().query(
				`SHOW INDEX FROM ${table} WHERE Key_name = '${plan.key.replace("_ts", "")}'`
			);
			expect(redundant).toHaveLength(0);
		}
	});

	it("should not block writers behind a long snapshot transaction, then build once it ends", async () => {
		await DATABASE.promise().query(
			"DROP INDEX idx_trades_symbol_ts ON market_trades"
		);
		await DATABASE.promise().query(
			"CREATE INDEX idx_trades_symbol ON market_trades (symbol)"
		);
		const snapshot = await createConnection({
			uri: process.env.TEST_MYSQL_URI,
		});
		await snapshot.query("START TRANSACTION WITH CONSISTENT SNAPSHOT");
		await snapshot.query("SELECT COUNT(*) FROM market_trades");
		const build = runner.runAsync("index-build");
		await new Promise((resolve) => setTimeout(resolve, 2000));
		const start = Date.now();
		await DATABASE.promise().query(
			"INSERT INTO market_trades (symbol, market, source, trade_id, price, quantity, side, timestamp) VALUES ('BTCUSDT', 'crypto', 'binance', 987654321, 1, 1, 'buy', NOW(3))"
		);
		expect(Date.now() - start).toBeLessThan(10_000);
		await snapshot.query("COMMIT");
		await snapshot.end();

		const result = await build;
		expect(result.output).toContain("metadata lock wait timeout");
		expect(result.code).toBe(0);
		expect((await explain("market_trades")).key).toBe("idx_trades_symbol_ts");
		const [redundant] = await DATABASE.promise().query(
			"SHOW INDEX FROM market_trades WHERE Key_name = 'idx_trades_symbol'"
		);
		expect(redundant).toHaveLength(0);
	}, 60_000);
});
