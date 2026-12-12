# Table Schemas — Reference

Columns of the MySQL tables of the financial-scraper service. DDL: `scripts/migrations/`; entity types: `packages/contracts/src/market-data.types.ts`.

> For the architecture-level overview (which database, what for, entity relationships), see [Database Architecture](../architecture/databases.md).

## MySQL — Financial Scraper

Database: [DB_NAME](../deployment/DATABASE.md#mysql--financial-scraper), [service sheet](../services/financial-scraper.md).

### `market_candles` — OHLCV candle data

Columns: `id`, `symbol`, `market` (`MarketType`), `source`, `interval_value`, OHLC, `volume`, `trades` (nullable), `timestamp` (open time) and `close_timestamp`; types in the DDL (`0000000000000_initial_schema.up.sql`, `004`).

**Primary key:** `(symbol, market, interval_value, timestamp, source)`, the business key the upserts (`INSERT ... ON DUPLICATE KEY UPDATE`) rely on; `id` keeps its own index (`idx_candles_id`) again.

### `market_tickers` — 24-hour ticker statistics

Columns: `id`, `symbol`, `market`, `source`, the 24 h `open`/`high`/`low`, `last`, `volume`, `timestamp` (snapshot) and `close_time` (window close); types in the DDL.

**Primary key:** `(symbol, market, timestamp, source)`; `id` keeps `idx_tickers_id`.

### `market_order_books` — order book depth snapshots

Migration 008, ADR-0053. One row per depth snapshot the collector fetched (100 bids + 100 asks per symbol, once a minute), kept for historical replay. No API route reads it; the trainer does not use order books (ADR-0078). Purged by `db-retention` on `timestamp` after `RETENTION_ORDER_BOOKS_DAYS` (180 in K8s, ADR-0053).

Columns: `symbol`, `market`, `source`, `timestamp` (snapshot time), `bids` and `asks` (JSON `[price, quantity]` pairs, best first).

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

Columns (`014_add_signal_documents.up.sql`): `id` (sha256 of source and feed item id or URL), `source_id`, `url`, `title`, `published_at`, `first_seen_at`, `content_hash`, `language` and the nullable `enrichment_tool` / `enrichment_version` / `enrichment_result`.

**Index:** `idx_signal_documents_first_seen` (`first_seen_at`).

### `source_quarantine` — ban deadlines of the external sources

Columns (`019_add_source_quarantine.up.sql`): `scope` (primary key: `binance` or `signals`), `deadlines` (JSON object, source to epoch ms). Rewritten whole at each quarantine change, read at start.

## Index Conventions

- The `market_*` tables have a visible index on `timestamp` (`INVISIBLE` until migration `007_make_timestamp_indexes_visible`), so `timestamp` range queries use it
- `market_candles` and `market_tickers` have `(symbol, timestamp, id)` (`idx_*_symbol_ts`, built by `migrate.mjs index-build`, ADR-0088) for the paged symbol reads; it replaces `idx_*_symbol` of the baseline 0000
