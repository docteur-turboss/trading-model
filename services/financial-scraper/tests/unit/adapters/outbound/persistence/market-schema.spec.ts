import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import {
	TradingSymbol,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";
import {
	insertCandles,
	selectCandlesBy,
} from "../../../../../src/adapters/outbound/persistence/schema/candles.schema";
import { insertOrderBook } from "../../../../../src/adapters/outbound/persistence/schema/order-book.schema";
import {
	insertTicker,
	selectTickerBy,
} from "../../../../../src/adapters/outbound/persistence/schema/ticker24h.schema";
import { insertTradeBars } from "../../../../../src/adapters/outbound/persistence/schema/trade-bars.schema";

const query = jest.fn<(...args: any[]) => any>();
const db = { promise: () => ({ query }) } as never;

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
	query.mockReset();
	query.mockResolvedValue([[]]);
});

describe("market table upserts", () => {
	// Statements emitted before the shared upsert helper: ingestion dedup depends on them.
	it.each([
		[
			"candles",
			insertCandles,
			"INSERT INTO market_candles (symbol, market, source, interval_value, open, high, low, close, volume, trades, timestamp, close_timestamp) VALUES ? AS new ON DUPLICATE KEY UPDATE open = new.open, high = new.high, low = new.low, close = new.close, volume = new.volume, trades = new.trades, close_timestamp = new.close_timestamp",
			12,
		],
		[
			"ticker",
			insertTicker,
			"INSERT INTO market_tickers (symbol, market, source, open, high, low, last, volume, timestamp, close_time) VALUES ? AS new ON DUPLICATE KEY UPDATE open = new.open, high = new.high, low = new.low, last = new.last, volume = new.volume, close_time = new.close_time",
			10,
		],
		[
			"orderBook",
			insertOrderBook,
			"INSERT INTO market_order_books (symbol, market, source, timestamp, bids, asks) VALUES ? AS new ON DUPLICATE KEY UPDATE bids = new.bids, asks = new.asks",
			6,
		],
		[
			"tradeBars",
			insertTradeBars,
			"INSERT INTO market_trade_bars (symbol, market, source, timestamp, trade_count, volume, buy_volume, max_trade_quantity) VALUES ? AS new ON DUPLICATE KEY UPDATE trade_count = new.trade_count, volume = new.volume, buy_volume = new.buy_volume, max_trade_quantity = new.max_trade_quantity",
			8,
		],
	] as const)("%s emits the unchanged SQL", async (_n, insert, sql, width) => {
		await (insert as Insert)(db, [ITEM]);

		const [{ sql: statement, timeout }, [rows]] = query.mock.calls[0];
		expect(timeout).toBe(30_000);
		expect(statement.replace(/\s+/g, " ").trim()).toBe(sql);
		expect(rows[0]).toHaveLength(width);
	});
});

describe("paged market selects", () => {
	it("pages the instant's tickers by (timestamp, id), limit applied", async () => {
		expect(await selectTickerBy.at(db, AT, { limit: 3 })).toEqual([]);

		const [sql, params] = query.mock.calls[0];
		expect(sql).toContain("FROM market_tickers WHERE id IN (");
		expect(sql).toContain("timestamp <= ?");
		expect(sql).toMatch(/ORDER BY timestamp, id LIMIT \?$/);
		expect(params).toEqual([new Date(AT), 3]);
	});

	it("adds the window and the cursor of the page, and drops a null trade count", async () => {
		query.mockResolvedValue([[{ id: 1, trades: null }]]);

		const rows = await selectCandlesBy.symbol(db, BTC, {
			limit: 10,
			after: { timestamp: 5000, id: 7 },
			from: 1000,
			to: 9000,
		});

		const [sql, params] = query.mock.calls[0];
		expect(sql).toContain(
			"WHERE symbol = ? AND timestamp >= ? AND timestamp < ? AND (timestamp > ? OR (timestamp = ? AND id > ?))"
		);
		expect(params).toEqual([
			BTC,
			new Date(1000),
			new Date(9000),
			new Date(5000),
			new Date(5000),
			7,
			10,
		]);
		expect(rows).toEqual([{ id: 1 }]);
	});
});
