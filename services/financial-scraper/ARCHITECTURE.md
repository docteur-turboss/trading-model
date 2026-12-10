# Financial Scraper — Architecture

Routes, tables, scheduling, rate limiting, signals and environment: [docs/services/financial-scraper.md](../../docs/services/financial-scraper.md).

The scrape cycle (`src/adapters/inbound/cron/`, `src/application/worker-orchestrator.ts`) fetches each symbol from `MarketDataSourcePort`, then persists it, resuming at the newest stored candle. Binance (`src/adapters/outbound/binance/`, ADR-0026) is the only implementation: a new market data source is an adapter of that port and a value of `DataSource`; the cycle does not change.
