# Database Architecture

The project uses two database engines (MySQL, Redis) managed by different services.

## MySQL — Financial Scraper

Used by `financial-scraper` to persist market data. All tables live in the `financial_scraper` database. Queries are raw SQL over the `mysql2` pool.

Columns and types: the DDL in `scripts/migrations/`; entity types: `packages/contracts/src/market-data.types.ts`. What the DDL does not say:

- `market_candles` (primary key `symbol, market, interval_value, timestamp, source`) and `market_tickers` (`symbol, market, timestamp, source`): the business key the upserts (`INSERT ... ON DUPLICATE KEY UPDATE`) rely on; `id` keeps its own index. `timestamp` is the open time of a candle, the open time of the 24 h window of a ticker (`closeTimestamp` is its close; a reader needing no future values must use `closeTimestamp`). `(symbol, timestamp, id)` (`idx_*_symbol_ts`) serves the paged symbol reads and is built outside the migration job by `migrate.mjs index-build` (ADR-0088).
- `market_order_books` (ADR-0053): one row per depth snapshot (100 bids + 100 asks, `[price, quantity]` JSON pairs, best first, once a minute), kept for replay; read by a `financial-scraper` service-to-service route (ADR-0099), never public. A replayed snapshot overwrites its row. Purged after `RETENTION_ORDER_BOOKS_DAYS`.
- `market_trade_bars` (ADR-0099, issue #4204): one row per symbol and closed minute holding a trade (`timestamp` = minute open), from the Binance aggregate trades: `trade_count`, `volume`, `buy_volume` (taker buys), `max_trade_quantity`, base asset quantities. Primary key (`symbol`, `market`, `source`, `timestamp`), index on `timestamp`; a minute collected again overwrites its row. Read by a `financial-scraper` service-to-service route, never public. Purged after `RETENTION_DAYS`.
- `signals` (ADR-0036): the signal envelope in columns, the canonical payload of its dimension in `payload` (`PAYLOADS`: `metric`, `value`, `unit`, optional `details`, plus the fields of the dimension). `id` is the sha256 of source, subject, metric and observation key: a replayed collection inserts nothing (`ON DUPLICATE KEY UPDATE id = id`). Exactly one subject among `asset_id`, `sector` and `area` (`chk_signals_one_subject`). `observed_at` is never earlier than the value was public (point in time): the source's time when safe, else the first collection that saw it; `ingested_at` is the fetch time; `confidence_score` the source reliability (0–1). The three `(subject, observed_at)` indexes serve `GET /v2/financial-scraper/signals/assets/:assetId`, `(observed_at)` the retention purge, `(source_id, ingested_at, observed_at)` the freshness read at collector start.
- `signal_documents` (ADR-0084): one row per feed document, no body and no party or author name; purged 90 days after `first_seen_at`.
- `source_quarantine`: ban deadlines of the external sources, `scope` (`binance`, `signals` or `signals-success`) to a JSON object of source to epoch ms, rewritten whole at each change and read at start.

## MySQL — Audit Logger

audit-logger stores the audit trail (hash chain, ADR-0027) in the same `financial_scraper` database: tables `audit_events` and `audit_chain_state` (migration `017_add_audit_trail`). The payload is JSON text, with metadata columns (`topic`, `event_type`, `publisher`, `instance_id`, `message_id`, `correlation_id`) and `expires_at`. One writer at a time on the chain head: the named lock `GET_LOCK('audit_chain_head')` per batch (ADR-0050). The `db-retention` CronJob deletes expired rows.

K8s: MySQL user `audit-logger`, bound to its client Certificate `mysql-client-audit-logger` (`REQUIRE ISSUER / SUBJECT`, Job `db-migrate-user`), with SELECT, INSERT on `audit_events` and SELECT, INSERT, UPDATE on `audit_chain_state` (Job `db-migrate-grants`). Compose: the same user, created by the one-shot `audit-db-user` (`deploy/compose/audit-user.sh`, grants in `scripts/audit-grants.sql`), password `MYSQL_AUDIT_PASSWORD`. The audit tables stay in `financial_scraper` (ADR-0027, decision 7).

The MySQL user `scraper` has SELECT, INSERT, UPDATE on its own tables only, nothing on the audit tables. A new financial-scraper table needs its name in three lists: `scripts/audit-grants.sql` (compose), `deploy/helm/trading-model/templates/migrations.yaml` (K8s) and `scripts/restore-k8s.sh`.

Network access (K8s, issues #727, #747): each database port accepts only its listed clients (`mysql-network-policy`, `redis-network-policy` in `deploy/k8s/infra/mysql.yaml`, `redis.yaml`). A new client is a label there, checked on kind by `verify_db_ingress`. Backups and restores go through `kubectl exec`.

TLS: [MySQL](../deployment/MYSQL_TLS.md), [Redis](../deployment/REDIS_TLS.md).

## Redis — who uses it, with which keys

Only the bus services talk to Redis (K8s: `redis-headless:6380`, one pod). Never `KEYS` (not granted, ADR-0047).

| Service | Key prefix | Commands | Purpose |
| ------- | ---------- | -------- | ------- |
| audit-logger, trader-trainer, risk-execution, decision-consumer, model-evaluator, admin-interface (publishes `admin.action.recorded` only) | per stream (Redis 7 selectors): `journal:<topic>` written (`XADD`, `XDEL`, `XGROUP`) only for the topics the service publishes, `journal:<topic>` read and acknowledged and `dead:<topic>` written only for the topics it subscribes to; `journal-groups` (`SADD`, `SMEMBERS`). Topic lists = `EVENT_PUBLISHERS` / `EVENT_SUBSCRIBERS` (`@trading-model/contracts/event-routes`), checked against `redis.sh` by `bus-acl.spec.ts` | stream commands of those selectors only | Bus library: publish and consume in process (ADR-0073); users created when `REDIS_<SERVICE>_PASSWORD` is set |
| decision-consumer (more) | `trading-model:decision-consumer:hwm:<allocator-version>`, `hwm-equity:<allocator-version>`, `hwm-current` | `MGET GET SET EVAL` (Lua: atomic max, never lowers) | Equity and equity high-water mark of the promoted allocator (ADR-0076 §8, `FEATURE_HIERARCHY_DECISIONS`); a version started whose key is gone decides nothing and alerts (`DecisionHighWaterLost`) |
| redis_exporter sidecar (user `exporter`) | none | `PING INFO CLIENT SETNAME SLOWLOG GET/LEN LATENCY LATEST/HISTOGRAM` | Metrics (ADR-0056): never `CONFIG GET` |
| operator (`REDIS_INTERNAL_PASSWORD`) | `trading-model:message-manager:*` | `PING XGROUP SREM` | Probes; retired-topic procedure of `runbook-message-bus-outage.md` (`XGROUP DESTROY`, `SREM journal-groups`) |

Isolation (ADR-0047, K8s): each row is an ACL user (the six bus services and `operator`) limited to its key pattern and to these commands plus `PING INFO ROLE CLIENT SETNAME/SETINFO MULTI EXEC`; the default user is off. Rules live in `deploy/k8s/infra/redis.sh`; `packages/persistence/tests/db/redis.db.spec.ts` proves a service is refused outside its prefix, and the `exporter` user outside its read-only commands. Compose runs one unauthenticated Redis (dev).

## Monitoring users

One read-only exporter user per database: [ADR-0056](../adr/0056-infrastructure-metrics-exporters.md).

## Schema Validation

The message broker uses **Zod validation schemas** in `packages/messaging-client/src/messages/schemas/` to enforce message shapes and metadata.
