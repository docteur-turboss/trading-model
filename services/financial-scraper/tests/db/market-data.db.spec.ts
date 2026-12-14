import { readdirSync } from "node:fs";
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
	NonNegativeInt,
	Price,
	TradingSymbol,
	UnixTimestamp,
	Volume,
} from "@trading-model/primitives/primitives";
import { createMySqlQuarantineStore } from "../../src/adapters/outbound/persistence/quarantine-store";
import {
	insertCandles,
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
import {
	insertTradeBars,
	selectTradeBars,
} from "../../src/adapters/outbound/persistence/schema/trade-bars.schema";
import { createMySqlSignalStore } from "../../src/adapters/outbound/persistence/signal-store";
import { SourceQuarantine } from "../../src/application/source-quarantine";
import { closeDatabase, DATABASE } from "../../src/config/db";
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

async function query<Row>(sql: string, params?: unknown[]): Promise<Row[]> {
	const [rows] = await DATABASE.promise().query(sql, params);
	return rows as Row[];
}

const appliedMigrations = async () =>
	(await query<{ id: string }>("SELECT id FROM _migrations ORDER BY id")).map(
		(row) => row.id
	);

async function expectSchema(ids: string[], names: string[]): Promise<void> {
	await expect(appliedMigrations()).resolves.toEqual(ids);
	await expect(tables()).resolves.toEqual(names);
}

const btcCandles = () => selectCandlesBy.symbol(DATABASE, SYMBOL, PAGE);

const SERIES_KEY = {
	symbol: SYMBOL,
	market: MarketType.Crypto,
	source: SourceType.Binance,
};
const PRICES = {
	open: Price.of(100.5),
	high: Price.of(110.25),
	low: Price.of(99.125),
};

function candle(overrides: Partial<CandleData> = {}): CandleData {
	return {
		...SERIES_KEY,
		...PRICES,
		interval: CandleInterval.Min1,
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
		...SERIES_KEY,
		...PRICES,
		last: Price.of(105.0625),
		volume: Volume.of(1234.5),
		timestamp: T0,
		closeTimestamp: UnixTimestamp.of(T0 + 86_399_999),
		...overrides,
	};
}

function orderBook(overrides: Partial<OrderBookData> = {}): OrderBookData {
	return {
		...SERIES_KEY,
		bids: new Set([
			{ price: Price.of(100.5), quantity: Volume.of(2) },
			{ price: Price.of(100.25), quantity: Volume.of(0.125) },
		]),
		asks: new Set([{ price: Price.of(100.75), quantity: Volume.of(1.5) }]),
		timestamp: T0,
		...overrides,
	};
}

const count = async (table: string) =>
	(await query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))[0].n;

const tables = async () =>
	(
		await query<{ name: string }>(
			"SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY name"
		)
	).map((row) => row.name);

beforeAll(() => {
	migrate("up");
});

beforeEach(async () => {
	for (const table of [
		"market_candles",
		"market_tickers",
		"market_order_books",
		"market_trade_bars",
		"signals",
		"source_quarantine",
	]) {
		await query(`DELETE FROM ${table}`);
	}
});

afterAll(async () => {
	await closeDatabase();
	runner.cleanup();
});

describe("scripts/migrate.mjs — real MySQL", () => {
	const ALL_TABLES = [
		"_migration_steps",
		"_migrations",
		"audit_chain_state",
		"audit_events",
		"market_candles",
		"market_order_books",
		"market_tickers",
		"market_trade_bars",
		"signal_documents",
		"signals",
		"source_quarantine",
	];

	it("should roll back every migration, newest first, and re-apply them", async () => {
		await expectSchema(MIGRATION_IDS, ALL_TABLES);

		// Oldest first, initial_schema would drop the tables the next down needs.
		migrate("down", "all");
		await expectSchema([], ["_migration_steps", "_migrations"]);
		await expect(count("_migration_steps")).resolves.toBe(0);

		migrate("up");
		await expectSchema(MIGRATION_IDS, ALL_TABLES);
	});

	it("should drop the purge EVENT left by the first version of 003 on up (issue #3982)", async () => {
		// Down to before 018, which drops the EVENT.
		const after018 =
			MIGRATION_IDS.length -
			MIGRATION_IDS.indexOf("018_drop_legacy_market_data_purge_event");
		migrate("down", String(after018));
		await query(
			"CREATE EVENT purge_old_market_data ON SCHEDULE EVERY 1 DAY DISABLE DO DELETE FROM market_candles WHERE 1 = 0"
		);

		migrate("up");
		await expect(
			query(
				"SELECT event_name FROM information_schema.events WHERE event_schema = DATABASE()"
			)
		).resolves.toEqual([]);
		await expectSchema(MIGRATION_IDS, ALL_TABLES);
	});
});

describe("source_quarantine — real MySQL", () => {
	it("keeps a ban deadline across a restart, apart for each scope", async () => {
		let now = 1_000;
		const store = createMySqlQuarantineStore(DATABASE, "binance");
		const before = new SourceQuarantine(5_000, 1, () => now, store);
		before.fail("binance", 60_000);
		// The save runs in the background.
		for (let i = 0; i < 50 && !(await store.load()).binance; i++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		await expect(store.load()).resolves.toEqual({ binance: 61_000 });

		const restarted = new SourceQuarantine(5_000, 1, () => now, store);
		await restarted.restore();
		expect(restarted.isOpen("binance")).toBe(true);
		now = 61_000;
		expect(restarted.isOpen("binance")).toBe(false);
		await expect(
			createMySqlQuarantineStore(DATABASE, "signals").load()
		).resolves.toEqual({});
	});
});

describe("market_candles — real MySQL", () => {
	it("should round-trip a candle with its millisecond timestamps, stored as UTC", async () => {
		await insertCandles(DATABASE, [candle()]);

		const [row] = await btcCandles();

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
		// Raw value: a pool round trip alone cannot tell UTC from the process TZ.
		const [raw] = await query<{ ts: string }>(
			"SELECT CAST(timestamp AS CHAR) AS ts FROM market_candles"
		);
		expect(raw.ts).toBe("2026-01-02 03:04:05.678");
	});

	it("should update a re-fetched candle in place instead of duplicating it", async () => {
		await insertCandles(DATABASE, [candle()]);

		await insertCandles(DATABASE, [
			candle({ close: Price.of(107), volume: Volume.of(20) }),
		]);

		await expect(count("market_candles")).resolves.toBe(1);
		const [row] = await btcCandles();
		expect(row).toMatchObject({ close: 107, volume: 20 });
	});

	it("should page by (timestamp, id) within the window, resuming after the cursor", async () => {
		const at = (ms: number) => UnixTimestamp.of(T0 + ms);
		await insertCandles(
			DATABASE,
			[0, 60_000, 120_000, 180_000].map((ms) => candle({ timestamp: at(ms) }))
		);
		const window = { from: at(60_000), to: at(180_000) };

		const first = await selectCandlesBy.symbol(DATABASE, SYMBOL, {
			...window,
			limit: 1,
		});
		const rest = await selectCandlesBy.symbol(DATABASE, SYMBOL, {
			...window,
			limit: 10,
			after: { timestamp: first[0].timestamp.getTime(), id: first[0].id },
		});

		expect([...first, ...rest].map((row) => row.timestamp.getTime())).toEqual([
			at(60_000),
			at(120_000),
		]);
	});
});

describe("market_tickers — real MySQL", () => {
	it("should upsert tickers on their business key and answer an instant with the latest of each symbol at or before it", async () => {
		const eth = TradingSymbol.of("ETHUSDT");
		const at = (ms: number) => UnixTimestamp.of(T0 + ms);
		await insertTicker(DATABASE, [
			ticker({ timestamp: at(-2000) }),
			ticker({ timestamp: at(-1000) }),
			ticker({ timestamp: at(1000) }),
			ticker({ symbol: eth, timestamp: at(-3000) }),
		]);
		await insertTicker(DATABASE, [
			ticker({ timestamp: at(-1000), last: Price.of(108) }),
		]);

		const rows = await selectTickerBy.at(DATABASE, T0, PAGE);

		await expect(count("market_tickers")).resolves.toBe(4);
		expect(rows.map((r) => [r.symbol, r.timestamp.getTime()])).toEqual([
			[eth, at(-3000)],
			[SYMBOL, at(-1000)],
		]);
		expect(rows[1]).toMatchObject({ last: 108, volume: 1234.5 });
		expect(rows[1].closeTimestamp.getTime()).toBe(T0 + 86_399_999);
	});
});

describe("market_order_books — real MySQL (ADR-0053)", () => {
	it("should replay the snapshots of a symbol of one source in a range, oldest first", async () => {
		await insertOrderBook(DATABASE, [
			orderBook({ timestamp: UnixTimestamp.of(T0 + 60_000) }),
			orderBook(),
			orderBook({ source: SourceType.Nyse, asks: new Set() }),
		]);

		const sent = jest.spyOn(Object.getPrototypeOf(DATABASE.promise()), "query");
		const books = await selectOrderBooks(DATABASE, {
			symbol: SYMBOL,
			market: MarketType.Crypto,
			source: SourceType.Binance,
			from: T0,
			to: T0 + 60_000,
			limit: 10,
		});

		expect(books).toEqual([
			{
				...SERIES_KEY,
				timestamp: T0,
				bids: [
					[100.5, 2],
					[100.25, 0.125],
				],
				asks: [[100.75, 1.5]],
			},
		]);
		const [sql, params] = sent.mock.calls[0] as [string, unknown[]];
		sent.mockRestore();
		// A range on the primary key, not a scan of the table.
		await expect(query(`EXPLAIN ${sql}`, params)).resolves.toMatchObject([
			{ type: "range", key: "PRIMARY" },
		]);
	});
});

describe("market_trade_bars — real MySQL (ADR-0099)", () => {
	it("should upsert a re-collected minute and read a range of one series, oldest first", async () => {
		const bar = (minutes: number, overrides = {}) => ({
			...SERIES_KEY,
			timestamp: T0 + minutes * 60_000,
			tradeCount: 3,
			volume: 1.5,
			buyVolume: 0.25,
			maxTradeQuantity: 1.125,
			...overrides,
		});
		await insertTradeBars(DATABASE, [
			bar(1),
			bar(0, { tradeCount: 1 }),
			bar(0, { source: SourceType.Nyse }),
		]);
		await insertTradeBars(DATABASE, [bar(0)]);

		const sent = jest.spyOn(Object.getPrototypeOf(DATABASE.promise()), "query");
		const bars = await selectTradeBars(DATABASE, {
			...SERIES_KEY,
			from: T0,
			to: T0 + 120_000,
			limit: 10,
		});

		expect(bars).toEqual([bar(0), bar(1)]);
		const [sql, params] = sent.mock.calls[0] as [string, unknown[]];
		sent.mockRestore();
		// A range on the primary key, not a scan of the table.
		await expect(query(`EXPLAIN ${sql}`, params)).resolves.toMatchObject([
			{ type: "range", key: "PRIMARY" },
		]);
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

	it("should give the newest ingested and observed instants of each source", async () => {
		await MySqlSignalStore.save([
			signal(),
			signal({
				id: "9".repeat(64),
				observedAt: new Date(OBSERVED + 1000).toISOString(),
			}),
			// Newer observation, ingested out of the 31-day window: ignored.
			signal({
				id: "8".repeat(64),
				observedAt: new Date(OBSERVED + 2000).toISOString(),
				ingestedAt: new Date(Date.UTC(2026, 9, 1)).toISOString(),
			}),
			// Stopped long ago: the window follows its own newest ingestion.
			signal({
				id: "7".repeat(64),
				sourceId: "stopped-source",
				observedAt: new Date(Date.UTC(2020, 0, 1)).toISOString(),
				ingestedAt: new Date(Date.UTC(2020, 0, 2)).toISOString(),
			}),
		]);

		await expect(MySqlSignalStore.newestBySource()).resolves.toEqual(
			new Map([
				[
					"wikipedia-pageviews",
					{ ingestedAt: OBSERVED + 3000, observedAt: OBSERVED + 1000 },
				],
				[
					"stopped-source",
					{
						ingestedAt: Date.UTC(2020, 0, 2),
						observedAt: Date.UTC(2020, 0, 1),
					},
				],
			])
		);
	});

	it("should keep the first value of a replayed signal, replace it when restated", async () => {
		const second = signal({ payload: { ...PAYLOAD, value: 1 } });
		await MySqlSignalStore.save([signal()]);
		await MySqlSignalStore.save([second, signal()]);
		await expect(findBtc()).resolves.toEqual([signal()]);

		await MySqlSignalStore.save([second], true);

		await expect(count("signals")).resolves.toBe(1);
		await expect(findBtc()).resolves.toEqual([second]);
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
			signal({
				id: "8".repeat(64),
				dimension: "contextual",
			} as Partial<Signal>),
			// [from, to): the end of the window is out, its start in.
			signal({ id: "6".repeat(64), observedAt: at(Date.UTC(2026, 10, 4)) }),
			signal({ id: "7".repeat(64), observedAt: at(Date.UTC(2026, 10, 3)) }),
		]);

		const ids = (await findBtc()).map((s) => s.id[0]);

		expect(ids).toEqual(["7", "3", "9", "2"]);
		await expect(findBtc(2)).resolves.toHaveLength(2);
	});

	it("should refuse a row on two subjects or none", async () => {
		await expect(
			MySqlSignalStore.save([signal({ assetId: null })])
		).rejects.toThrow(/chk_signals_one_subject/);
		await expect(
			MySqlSignalStore.save([signal({ sector: "crypto" })])
		).rejects.toThrow(/chk_signals_one_subject/);
	});
});
