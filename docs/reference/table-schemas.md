# Table Schemas — Reference

Full SQL DDL and entity type definitions for MySQL tables used by the financial-scraper service.

> For the architecture-level overview (which database, what for, entity relationships), see [Database Architecture](../architecture/databases.md).

## MySQL — Financial Scraper

All tables live in the `financial_scraper` database (configurable via `DB_NAME` env var).

### `market_candles` — OHLCV candle data

| Column | Type | Constraints | Description |
| ------ | ---- | ----------- | ----------- |
| `id` | `INT` | `AUTO_INCREMENT`, `PK` | Surrogate key |
| `symbol` | `VARCHAR(32)` | `NOT NULL`, `PK` | Trading pair / ticker (e.g. `BTCUSDT`) |
| `market` | `VARCHAR(16)` | `NOT NULL`, `PK` | Market type (`crypto`, `equity`, `bond`, `etf`, `fx`, `future`) |
| `source` | `VARCHAR(32)` | `NOT NULL`, `PK` | Data provider (`binance`, `nyse`, `bloomberg`) |
| `interval_value` | `VARCHAR(16)` | `NOT NULL`, `PK` | Candle interval (e.g. `1m`, `1h`, `1d`) |
| `open` | `DECIMAL(20,10)` | `NOT NULL` | Open price |
| `high` | `DECIMAL(20,10)` | `NOT NULL` | High price |
| `low` | `DECIMAL(20,10)` | `NOT NULL` | Low price |
| `close` | `DECIMAL(20,10)` | `NOT NULL` | Close price |
| `volume` | `DECIMAL(30,10)` | `NOT NULL` | Volume |
| `trades` | `INT` | `NULL` | Number of trades in the interval |
| `timestamp` | `DATETIME(3)` | `NOT NULL`, `PK` | Candle open time |
| `close_timestamp` | `DATETIME(3)` | `NOT NULL` | Candle close time |

**Primary key:** `(symbol, market, interval_value, timestamp, source)`, the business key the upserts (`INSERT ... ON DUPLICATE KEY UPDATE`) rely on; `id` keeps its own index (`idx_candles_id`). Migration 004 replaced the original `(id, ...)` key, which let every scrape insert the same candles again (the DDL below is the baseline 0000 migration).

```sql
CREATE TABLE IF NOT EXISTS `market_candles` (
    `id`               INT NOT NULL AUTO_INCREMENT,
    `symbol`           VARCHAR(32) NOT NULL,
    `market`           VARCHAR(16) NOT NULL,
    `source`           VARCHAR(32) NOT NULL,
    `interval_value`   VARCHAR(16) NOT NULL,
    `open`             DECIMAL(20,10) NOT NULL,
    `high`             DECIMAL(20,10) NOT NULL,
    `low`              DECIMAL(20,10) NOT NULL,
    `close`            DECIMAL(20,10) NOT NULL,
    `volume`           DECIMAL(30,10) NOT NULL,
    `trades`           INT NULL,
    `timestamp`        DATETIME(3) NOT NULL,
    `close_timestamp`  DATETIME(3) NOT NULL,
    PRIMARY KEY (`id`, `symbol`, `market`, `interval_value`, `timestamp`, `source`),
    INDEX `idx_candles_timestamp` (`timestamp` ASC),
    INDEX `idx_candles_symbol` (`symbol` ASC) VISIBLE
) ENGINE = InnoDB;
```

**TS entity interface** (`@trading-model/contracts` — `contracts/market-data.types`, re-exporting `contracts/market-data/candle.types`):

```ts
interface CandleData extends BaseMarketData {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  trades?: number;
  interval: string;
  closeTimestamp: number;
}
```

### `market_trades` — Individual trade data

No longer collected or read since issue #2693 (it held a sample of 100 trades per minute, not the trades); the table is dropped in the release after. Purged by `db-retention` on `timestamp` after `RETENTION_TRADES_DAYS` (180 in K8s).

| Column | Type | Constraints | Description |
| ------ | ---- | ----------- | ----------- |
| `id` | `BIGINT UNSIGNED` | `AUTO_INCREMENT` | Surrogate key (migration 012; was `INT`) |
| `symbol` | `VARCHAR(32)` | `NOT NULL`, `PK` | Trading pair / ticker |
| `market` | `VARCHAR(16)` | `NOT NULL`, `PK` | Market type |
| `source` | `VARCHAR(32)` | `NOT NULL`, `PK` | Data provider |
| `trade_id` | `BIGINT` | `NOT NULL`, `PK` | Exchange-assigned trade ID |
| `price` | `DECIMAL(20,10)` | `NOT NULL` | Execution price |
| `quantity` | `DECIMAL(30,10)` | `NOT NULL` | Executed quantity |
| `side` | `ENUM('buy','sell')` | `NOT NULL` | Trade direction |
| `timestamp` | `DATETIME(3)` | `NOT NULL`, `PK` | Trade timestamp |

**Composite PK:** `(symbol, market, source, trade_id, timestamp)`

```sql
CREATE TABLE `market_trades` (
    `id`          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `symbol`      VARCHAR(32) NOT NULL,
    `market`      VARCHAR(16) NOT NULL,
    `source`      VARCHAR(32) NOT NULL,
    `trade_id`    BIGINT NOT NULL,
    `price`       DECIMAL(20,10) NOT NULL,
    `quantity`    DECIMAL(30,10) NOT NULL,
    `side`        ENUM('buy', 'sell') NOT NULL,
    `timestamp`   DATETIME(3) NOT NULL,
    PRIMARY KEY (`symbol`, `market`, `source`, `trade_id`, `timestamp`),
    INDEX `idx_trades_id` (`id`),
    INDEX `idx_trades_timestamp` (`timestamp` ASC),
    INDEX `idx_trades_symbol` (`symbol` ASC) VISIBLE
) ENGINE=InnoDB;
```

No TS entity: the `TradeData` contract type was removed with the collection (#2693).

### `market_tickers` — 24-hour ticker statistics

| Column | Type | Constraints | Description |
| ------ | ---- | ----------- | ----------- |
| `id` | `INT` | `AUTO_INCREMENT`, `PK` | Surrogate key |
| `symbol` | `VARCHAR(32)` | `NOT NULL` | Trading pair / ticker |
| `market` | `VARCHAR(16)` | `NOT NULL` | Market type |
| `source` | `VARCHAR(32)` | `NOT NULL` | Data provider |
| `open` | `DECIMAL(20,10)` | `NOT NULL` | Open price in 24h window |
| `high` | `DECIMAL(20,10)` | `NOT NULL` | High price in 24h window |
| `low` | `DECIMAL(20,10)` | `NOT NULL` | Low price in 24h window |
| `last` | `DECIMAL(20,10)` | `NOT NULL` | Last price |
| `volume` | `DECIMAL(30,10)` | `NOT NULL` | Volume in 24h window |
| `timestamp` | `DATETIME(3)` | `NOT NULL` | Snapshot timestamp |
| `close_time` | `DATETIME(3)` | `NOT NULL` | 24h window close time |

**Primary key:** `(symbol, market, timestamp, source)` since migration 004 (was `(id, ...)`, see `market_candles`); `id` keeps `idx_tickers_id`. The DDL below is the baseline 0000 migration.

```sql
CREATE TABLE IF NOT EXISTS `market_tickers` (
    `id`               INT NOT NULL AUTO_INCREMENT,
    `symbol`           VARCHAR(32) NOT NULL,
    `market`           VARCHAR(16) NOT NULL,
    `source`           VARCHAR(32) NOT NULL,
    `open`             DECIMAL(20,10) NOT NULL,
    `high`             DECIMAL(20,10) NOT NULL,
    `low`              DECIMAL(20,10) NOT NULL,
    `last`             DECIMAL(20,10) NOT NULL,
    `volume`           DECIMAL(30,10) NOT NULL,
    `timestamp`        DATETIME(3) NOT NULL,
    `close_time`       DATETIME(3) NOT NULL,
    PRIMARY KEY (`id`, `symbol`, `market`, `timestamp`, `source`),
    INDEX `idx_tickers_timestamp` (`timestamp` ASC),
    INDEX `idx_tickers_symbol` (`symbol` ASC) VISIBLE
) ENGINE = InnoDB;
```

**TS entity interface** (`@trading-model/contracts` — `contracts/market-data.types`, re-exporting `contracts/market-data/ticker.types`):

```ts
interface TickerData extends BaseMarketData {
  low: number;
  open: number;
  high: number;
  last: number;
  volume: number;
  closeTimestamp: number;
}
```

### `market_order_books` — order book depth snapshots

Migration 008, ADR-0053. One row per depth snapshot the collector fetched (100 bids + 100 asks per symbol, once a minute), kept for historical replay. No API route reads it; the trainer does not use order books (ADR-0078). Purged by `db-retention` on `timestamp` after `RETENTION_ORDER_BOOKS_DAYS` (180 in K8s, ADR-0053).

| Column | Type | Constraints | Description |
| ------ | ---- | ----------- | ----------- |
| `symbol` | `VARCHAR(32)` | `NOT NULL`, `PK` | Trading pair / ticker |
| `market` | `VARCHAR(16)` | `NOT NULL`, `PK` | Market type |
| `source` | `VARCHAR(32)` | `NOT NULL`, `PK` | Data provider |
| `timestamp` | `DATETIME(3)` | `NOT NULL`, `PK` | When the scraper took the snapshot |
| `bids` | `JSON` | `NOT NULL` | `[price, quantity]` pairs, best (highest) first |
| `asks` | `JSON` | `NOT NULL` | `[price, quantity]` pairs, best (lowest) first |

**Primary key:** `(symbol, market, source, timestamp)`: a replayed snapshot overwrites its row. **Index:** `idx_order_books_timestamp` (visible), used by the retention job.

### `signals` — signals of every dimension

Migration 006, ADR-0036. One observation about an asset, a whole sector or an economic area, collected from the source registry (`services/financial-scraper/src/config/signal-registry.json`): the signal envelope in columns, its canonical payload in JSON.

| Column | Type | Constraints | Description |
| ------ | ---- | ----------- | ----------- |
| `id` | `CHAR(64)` | `NOT NULL`, `PK` | sha256 of source, subject, metric and observation key: a replayed collection inserts nothing (`ON DUPLICATE KEY UPDATE id = id`) |
| `schema_version` | `SMALLINT UNSIGNED` | `NOT NULL` | `SIGNAL_SCHEMA_VERSION` the row was written with |
| `source_id` | `VARCHAR(64)` | `NOT NULL` | Registry source |
| `dimension` | `VARCHAR(32)` | `NOT NULL` | `market`, `fundamental`, `social`, `contextual`, `legal`, `macro` |
| `asset_id` | `VARCHAR(32)` | `NULL` | Asset of the signal; null for a sector or area signal |
| `sector` | `VARCHAR(32)` | `NULL` | Sector of a sector signal (e.g. weather for `agriculture`); null for an asset or area signal |
| `area` | `VARCHAR(32)` | `NULL` | Migration 009. Economic area of an area signal (e.g. `EA`, macro data served to every asset listing it in `areas`); null otherwise |
| `observed_at` | `DATETIME(3)` | `NOT NULL` | Never earlier than the value was public (point in time): the source's time when safe, else the first collection that saw it |
| `ingested_at` | `DATETIME(3)` | `NOT NULL` | When the scraper fetched it |
| `confidence_score` | `DOUBLE` | `NOT NULL` | Source reliability at collection time, 0–1 |
| `payload` | `JSON` | `NOT NULL` | Canonical payload of the dimension (`PAYLOADS`): `metric` (e.g. `spot_rate_10y`, `us-gaap:EarningsPerShareDiluted`), `value`, `unit`, optional `details`, plus `period`, `filing`, `platform`/`topic`, `location`, `jurisdiction` or `area` depending on the dimension |

**Constraint:** `chk_signals_one_subject`, exactly one of `asset_id`, `sector` and `area`. **Indexes:** `(asset_id, observed_at)`, `(sector, observed_at)` and `(area, observed_at)`, the three parts of `GET /signals/assets/:assetId`, `(observed_at)` (migration 010) for the retention purge, and `(source_id, ingested_at, observed_at)` (migration 015) for the freshness read at collector start. `009` down deletes the area rows.

### `signal_documents` — documents behind text signals

Migration 014, ADR-0084. One row per feed document: no body, no party or author name. Purged by `db-retention` on `first_seen_at` after 90 days.

| Column | Type | Constraints | Description |
| ------ | ---- | ----------- | ----------- |
| `id` | `CHAR(64)` | `NOT NULL`, `PK` | sha256 of source and feed item id or URL |
| `source_id` | `VARCHAR(64)` | `NOT NULL` | Registry source |
| `url` | `VARCHAR(2048)` | `NOT NULL` | Document URL |
| `title` | `VARCHAR(512)` | `NOT NULL` | Document title |
| `published_at` | `DATETIME(3)` | `NULL` | Publication time given by the feed |
| `first_seen_at` | `DATETIME(3)` | `NOT NULL`, default `CURRENT_TIMESTAMP(3)` | First collection |
| `content_hash` | `CHAR(64)` | `NOT NULL` | Hash of the content |
| `language` | `VARCHAR(16)` | `NULL` | Document language |
| `enrichment_tool` | `VARCHAR(64)` | `NULL` | Enrichment tool |
| `enrichment_version` | `VARCHAR(32)` | `NULL` | Its version |
| `enrichment_result` | `JSON` | `NULL` | Its result |

**Index:** `idx_signal_documents_first_seen` (`first_seen_at`).

### Shared base interface

```ts
interface BaseMarketData {
  symbol: string;
  source: SourceType; // 'binance' | 'nyse' | 'bloomberg'
  timestamp: number;
  market: MarketType; // 'crypto' | 'equity' | 'bond' | 'etf' | 'fx' | 'future'
}
```

## Index Conventions

- The `market_*` tables have a visible index on `timestamp` (`INVISIBLE` until migration `007_make_timestamp_indexes_visible`), so `timestamp` range queries use it
- `market_candles`, `market_trades` and `market_tickers` have `(symbol, timestamp, id)` (`idx_*_symbol_ts`, built by `migrate.mjs index-build`, ADR-0088) for the paged symbol reads; it replaces `idx_*_symbol`, which the DDL above still shows (baseline 0000)

## Entity Types Not Yet Persisted

This interface exists in `@trading-model/contracts` (`contracts/market-data/orderbook.types`) but has **no corresponding table** yet:

- `BookTickerData` — best bid/ask ticker (`bid`, `ask`, `bidQty`, `askQty`)
