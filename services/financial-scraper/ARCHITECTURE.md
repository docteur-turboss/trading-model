# Financial Scraper — Architecture

Routes, tables, scheduling, rate limiting, signals and environment: [docs/services/financial-scraper.md](../../docs/services/financial-scraper.md). This file holds the internal data flow and the module breakdown.

## Data Flow

```
Binance API
     │
     ▼
binance.client.ts  ─── Axios instance (rate-limited, retry-capable)
     │
     ▼
BinanceNormalizer  ─── Raw → Normalized entity conversion
     │
     ▼
BinanceMarketDataSource ─── MarketDataSourcePort (domain): snapshot per symbol
     │
     ▼
WorkerOrchestrator ─── fetch → persist, per symbol (under ScrapeCronOrchestrator + p-limit)
     │
     ▼
MarketDataPersister.persist()
     │
     ├── insertCandles()   → MySQL (market_candles)
     ├── insertOrderBook() → MySQL (market_order_books)
     └── insertTicker()    → MySQL (market_tickers)
```

## Components

| Concern | Where | Notes |
| --- | --- | --- |
| HTTP client | `src/config/http.ts` | Per-baseURL token bucket (the request `weight` is the Binance API cost) and retry; retry and quarantine rules: ADR-0026 |
| Binance adapter | `src/adapters/outbound/binance/` | URLs, weights, client, normalizers; the only `MarketDataSourcePort` today (ADR-0026) |
| Scrape cycle | `src/adapters/inbound/cron/`, `src/application/worker-orchestrator.ts` | Per symbol: fetch, then persist; resumes at the newest stored candle |
| Persistence | `src/adapters/outbound/persistence/` | Wired in `src/config/container.ts`; columns: [databases.md](../../docs/architecture/databases.md#mysql--financial-scraper) |
| Signals (ADR-0036) | `src/domain/signals.ts`, `src/application/signal-collector.ts`, `src/adapters/outbound/signal-sources/` | Registry: `src/config/signal-registry.json` |

Adding a source means an adapter implementing `MarketDataSourcePort` and a value of `DataSource`; the cycle does not change.
