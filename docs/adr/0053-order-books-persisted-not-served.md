# ADR-0053: Order Books Persisted in MySQL for Replay, Not Served by the API

**Status:** Accepted
**Date:** 2026-11
**Amended 2026-12-13** (owner decision, #4179): points 1 and 4 no longer hold for the trainer and `decision-consumer`, which may read the stored books by a service-to-service route, never a public one ([ADR-0099](./0099-trainer-inputs-from-order-book-trades-and-higher-candles.md), #4180).
**Related:** [ADR-0021](./0021-http-api-schemas-and-generated-openapi.md) (routes and OpenAPI from the Zod schemas), [ADR-0029](./0029-orphan-subsystems-retired-and-reachability-gate.md) (no orphan code), [ADR-0040](./0040-locked-resumable-migrations-and-expand-contract.md) (expand-only migration), [ADR-0051](./0051-mysql-retention-cronjob.md) (retention job)
**Verified by:** `services/financial-scraper/tests/db/market-data.db.spec.ts`, `services/financial-scraper/tests/db/retention.db.spec.ts`, `bun run api:check`, `bun run arch:check`

## Context

Order book snapshots accumulated in an unbounded in-memory `Map` in the collector (about 47 MB a day), the `/orderbook/...` routes reading it always answered `[]` in K8s, and no history existed for a replay (issue #554).

## Decision

1. **No route.** The four `/orderbook/...` routes, their Zod schemas, their `PUBLIC_ROUTES` entries and the in-memory store with its index are removed (owner's choice, option 1 on issue #554). The OpenAPI is regenerated.
2. **Persisted for replay.** Each snapshot is upserted into `market_order_books` (migration 008, expand-only): `symbol`, `market`, `source`, `timestamp` as primary key, `bids` / `asks` as JSON arrays of `[price, quantity]` pairs, best level first. A snapshot is read whole, never level by level, so one row per snapshot. A replayed snapshot overwrites its row.
3. **Retention like the other market data.** `scripts/retention-mysql.sh` purges the table on `timestamp` after `RETENTION_ORDER_BOOKS_DAYS` (default `RETENTION_DAYS`); the `retention` user gets `SELECT, DELETE` on it from `db-migrate-user`.
4. **Bus unchanged.** The collector still publishes the order book; the trainer still reads it there.

## Consequences

- The collector holds no order book in memory: its memory no longer grows with its uptime.
- Removing the routes breaks any outside caller of the gateway order book routes; none is known.
- Volume: about 5-6 KB per snapshot (JSON + InnoDB), roughly 15-20 MB a day for 2 symbols at one snapshot a minute, about 6 GB a year, 30 GB at the 5-year default retention; it grows with the symbols and goes into the daily dumps only: the weekly and monthly tiers leave the table out (ADR-0032, issue #1814). The K8s CronJob therefore sets `RETENTION_ORDER_BOOKS_DAYS` to 180 (default `RETENTION_DAYS`, as for signals): 180 × 18 MB ≈ 3.2 GB, about 16 % of the 20 Gi MySQL volume, with room left for candles, trades, tickers, signals and binlogs.
- A replay reads the table directly (no route): a route, if one is needed later, must read MySQL, never a process-local store.
- The reader is `selectOrderBooks` (`order-book.schema.ts`), reached by the operator command `order-book-replay` (`bin` of financial-scraper, JSON lines on stdout; issue #1423). model-evaluator replay and trainer order book features will call the same query when they are built.

## Review 2026-11-16 (issue #1383)

The owner kept the decision as is: collection, `market_order_books` and the 180-day K8s retention stay, because a reader is planned (replay in model-evaluator, order book features). Until it exists the table has no consumer; the reader is tracked in issue #1423, which must either wire it or bring the question back.
