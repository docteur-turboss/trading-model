# ADR-0099: The Trainer May Also Read the Order Book, Trades and Higher-Cadence Candles

**Status:** Accepted
**Date:** 2026-12
**Related:** ADR-0078 (deleted) (replaced), [ADR-0030](./0030-mt4-point-in-time-features-and-success-criteria.md) (point in time), [ADR-0039](./0039-configuration-feature-flags.md) (flags), [ADR-0076](./0076-multi-asset-trainer-shared-encoders-and-agent-hierarchy.md) (encoders, events), [ADR-0082](./0082-input-mask-gene.md) (input mask), [ADR-0053](./0053-order-books-persisted-not-served.md) (stored order books, amended), [ADR-0097](./0097-trainer-measurement-gate-until-2027-02-28.md) (admission thresholds and 2027-02-28 deadline, which apply to models trained on these inputs)
**Verified by:** `packages/model-runtime/tests/unit/market-groups.spec.ts`, `services/trader-trainer/tests/unit/domain/point-in-time.spec.ts`, `packages/model-runtime/tests/unit/forward-and-codec.spec.ts`, `services/financial-scraper/tests/unit/adapters/inbound/http/api-routes.spec.ts`, `services/financial-scraper/tests/db/market-data.db.spec.ts`, `services/financial-scraper/tests/unit/adapters/outbound/binance/trades.spec.ts`, `bun run api:check`, manual review 2026-12-13 (each step issue adds its spec here)

## Context

ADR-0078 (deleted) limited the inputs to the 1 min candle window. The owner's target multi-asset architecture reads more than that (decision of 2026-12-13, issue #4179).

## Decision

It replaces ADR-0078.

### Decided by the owner (2026-12-13, #4179)

1. **Sources.** Beside the 18 base inputs, the inputs may come from the stored order book history, the stored trade history, and 5 min, 15 min and 1 h candles aggregated from the stored 1 min candles.
2. **Read through the scraper.** The trainer and `decision-consumer` read them by a service-to-service route of financial-scraper, never a public one. The trainer still subscribes to no bus topic (ADR-0078 point 2, kept).
3. **Point in time** (ADR-0030). A feature of a bar reads only data timestamped before the close of that bar. A higher-cadence candle is read only once closed.
4. **Same `MarketStep`s.** Two pods give the same `MarketStep`s for the same symbol and window (kept from ADR-0078).
5. **One computation.** `@trading-model/model-runtime` computes the features, identically in training, replay and decision.
6. **Layout key.** `FEATURE_LAYOUT` grows by group.

### Confirmed by #4181

7. **Manifest.** The manifest `features.fields` names the fields of the groups the model reads. A model published before keeps the base layout and stays served.
8. **Flag.** `FEATURE_MARKET_INPUT_GROUPS` (ADR-0039, default false). False: same inputs and same published genome as before.

### Groups

Each is one group of the input mask (ADR-0082).

| Group | Fields, on the data before the bar close | Normalization |
| --- | --- | --- |
| `candles-5m`, `candles-15m`, `candles-1h` | the 9 candle fields and 8 sliding closes of the last closed candle | as the 1 min candle, over the last 24 closed bars of the cadence |
| `order-book` | from the latest snapshot, at most 5 min old: spread over mid price; bid minus ask quantity over their sum (top 10 and 100 levels); bid and ask quantity of the top 10 | ratios as they are; quantities over their mean of the 24 h up to the snapshot |
| `trades` | of the bar's own minute: buyer-initiated volume share; mean and largest trade size | share as it is; sizes over their mean of the 24 h up to the bar |

A group with no data for a bar reads zeros. Every statistic covers a fixed history (at most 1500 one-minute bars), so that training and decision read the same values whatever their window, and the manifest carries no mean; `decision-consumer` reads at least that history for such a model.

## Consequences

- Individual trades are not stored (`market_trades` was dropped, migration 016, #3471). Since issue #4204, financial-scraper stores per-minute aggregates of the Binance aggregate trades in `market_trade_bars` (count, volume, taker buy volume, largest trade), purged after `RETENTION_DAYS`, served by a financial-scraper service-to-service route ([financial-scraper.md](../services/financial-scraper.md)). The market group models read one-minute bars: the `trades` group reads the bar's own minute. Its history starts with that collection, with no backfill.
- Order book snapshots are stored once a minute and purged after `RETENTION_ORDER_BOOKS_DAYS` ([ADR-0053](./0053-order-books-persisted-not-served.md)): a training window cannot read the book further back.
- Book ticker and 24 h ticker stay out of the inputs.
