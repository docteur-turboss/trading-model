# ADR-0080: Daily Equity and ETF Prices from the Twelve Data Free Tier, as `market` Signals

**Status:** Accepted
**Date:** 2026-11
**Related:** [ADR-0036](./0036-multi-dimension-signals-mvp.md) (decisions 3, 9), [ADR-0075](./0075-non-commercial-signal-sources-admitted-and-tagged.md) (rank 2), issue #1272
**Amended by:** [ADR-0093](./0093-split-rewrites-the-stored-price-history.md) (decision 3)
**Verified by:** `services/financial-scraper/tests/unit/adapters/outbound/signal-sources/source-adapters.spec.ts`, `services/financial-scraper/tests/unit/config/signal-registry.spec.ts`

## Context

No equity or ETF price is collected: ADR-0036 found no source free for any use. ADR-0075 admits rank 2 (personal or research use) only when no rank 1 source gives the same data. Terms read on 2026-11-16; the owner's reading of 2026-11-16 excluded Tiingo (free plan: no persistent storage, no model training). Compared: Stooq, Alpha Vantage, Twelve Data, Finnhub, Tiingo; table of terms, quotas and coverage (issue #1272): `git show d6dd89526:docs/adr/0080-daily-prices-from-twelve-data-free-tier.md`.

Marketstack was dropped: its terms redirect to a page of links, nothing to read. No source reaches rank 1. Twelve Data is the only rank 2 source that gives the quota, stores for internal use and keeps the rights on derived data (model weights).

## Decision

1. Collect with Twelve Data (`twelvedata-daily-prices`): `terms: non-commercial`, `commercialLicence: available`, key `SIGNAL_KEY_TWELVEDATA` in the query parameter `apikey`, 1 request per asset and day against 800.
2. Signals of dimension `market`, in `signals`, not in `market_candles`: metrics `open`, `high`, `low`, `close`, `volume`; `period` = observation key = session day. The API's `close` is split-adjusted; no `adjusted_close` (no separate field).
3. Daily collection: `outputsize=10` (the last 10 sessions, still 1 credit per request) so a missed day is caught up by the next run (same id, stored once). *Amended by [ADR-0093](./0093-split-rewrites-the-stored-price-history.md): a split rewrites the whole stored history.* The adapter dates every bar at 21:00 UTC of its session day, live or backfill. The schedule (01:30 UTC, Tuesday to Saturday) runs after the US close.
4. History (issue #1483, owner decision 2026-11-24, restores `signal-backfill` removed by #2345): the registry entry `history` (`outputsize=500`, `start_date`/`end_date`, `pageDays` 700: one request per asset for about 500 bars, within 8 a minute and 800 a day, shared with the daily collection). A backfill dates each bar at 21:00 UTC of its session day, after the US close all year, so the point-in-time read (ADR-0083) never sees a bar before its session ended.

## Consequences

- Open clause: §2.3(g) forbids storing Data "beyond permitted timeframes specified in the Documentation"; the documentation fixes none (owner read the home page, the pricing page and `pricing.md`, 2026-11-16). Re-read when the plan changes.
- Open risk: the terms say nothing for or against model training; the weights are derived data (§2.2(c), §6.2), kept internal. §2.3(f) forbids derivative financial products without written agreement: the model must stay internal.
- §16.2(a): after termination, "All Data must be deleted within 30 days": this covers `signals` rows of this source and the backups. Procedure: purge `source_id = 'twelvedata-daily-prices'` at least one day before terminating (the bucket lifecycle expires objects asynchronously, up to about a day late). The weekly and monthly backup tiers no longer hold these rows (#3523, option (c)): `mysql-core` dumps `signals` without this source; the full `mysql` dump keeps them in the daily tier, whose local retention, Object Lock and `daily/` lifecycle rule are all 30 days (31 before #4115): the last copy holding the rows is gone within 30 days of the purge. The weekly and monthly `mysql-core` dumps taken before #3523 still hold them; they cannot be deleted early (Object Lock compliance mode binds the bucket owner too, ADR-0033) and expire by their tier rule (`weekly/` 85 days, `monthly/` 1830 days, then as long again as noncurrent versions, ADR-0033). No production bucket exists yet, so none of them is off-site in production; the staging MinIO bucket, checked on 2026-12-14 (#4115), holds no Twelve Data row in `weekly/` or `monthly/` and runs a 30-day lock and `daily/` rule.
- Coverage is US only: UCITS ETFs and European equities stay uncovered (Pro plan, 229 $ a month).
- The collection runs only where the key is set; `fs_signal_sources` and the startup log list the source as `non-commercial`. Commercial use needs the Twelve Data commercial licence first.
- Twelve Data receives the key, the collector IP and the functional User-Agent address: added to the data processing register and the third-party table.
