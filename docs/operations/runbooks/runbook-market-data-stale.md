# Runbook: Market Data Stale

**Severity:** L2 (the platform runs, but trades and training work on old data)
**Affected:** financial-scraper, trader-trainer

```bash
NS=trading-model-staging
# PROMQ '<promql>': define it first (on-call.md#health-check-endpoints)
```

## Which alert tells what

| Firing | Broken part |
| --- | --- |
| `MarketDataStale` (+ `TrainerMarketDataStale`) | collection: nothing is persisted, so nothing is published |
| `ScrapeCyclesFailing` | cycles run but fail (Binance, MySQL) |
| `SymbolMarketDataStale` | one symbol gets no candle, the others do: see [SymbolMarketDataStale](#symbolmarketdatastale) |
| `BinanceRestrictedLocation` | Binance geo-blocks the scraper (451): apply the ADR-0026 fallback |
| `BinanceQuarantined` | Binance answered 429, 418, 403 or 451: no call until the quarantine ends, see [Common causes](#common-causes) |
| `TrainerMarketDataStale` alone | read: the scraper persists, the trainer reads no fresh candle (scraper candle route, ACL, MySQL) |

## Triage (Kubernetes)

```bash
# 1. The single financial-scraper pod runs the crons.
kubectl -n $NS get deploy financial-scraper
kubectl -n $NS logs deploy/financial-scraper --tail=100 | grep -iE "symbol|schedule|error"

# 2. Symbols and schedule actually used
kubectl -n $NS exec deploy/financial-scraper -c financial-scraper -- env | grep -E "^(SYMBOLS_TO_TRACK|SCRAPE_INTERVAL)="   # SCRAPE_INTERVAL absent = default, every minute

# 3. Counters behind the alerts
PROMQ 'sum(increase(fs_candles_persisted_total[15m]))'
PROMQ 'sum by (result) (increase(fs_scrape_cycles_total[15m]))'
```

## Common causes

1. **No symbol tracked**: `SYMBOLS_TO_TRACK` empty. Set it to the `TRAINER_SYMBOLS` list.
2. **Scraper stopped**: `financial-scraper` scaled to 0 or crash looping.
3. **Binance unreachable**: `fs_binance_requests_total{status!="200"}` growing.
   - **451** (`BinanceRestrictedLocation`): Binance refuses the region.
     Confirm from the scraper pod:
     ```bash
     kubectl -n $NS exec deploy/financial-scraper -- \
       node -e "fetch('https://api.binance.com/api/v3/ping').then(r=>console.log(r.status))"
     ```
     Do **not** switch to `data-api.binance.vision` (terms forbid live
     trading, [ADR-0026](../../adr/0026-binance-public-market-data-kept.md)).
     The next fallback is another exchange, a development task: re-open
     [ADR-0026](../../adr/0026-binance-public-market-data-kept.md). Until
     then, stop the collection (empty `SYMBOLS_TO_TRACK`).
   - **403** (WAF), **418** (IP ban) or **429** (rate limit): quarantined until
     `Retry-After` (doubling backoff if absent). Lower the request weight (fewer
     `SYMBOLS_TO_TRACK`) and wait for the ban to expire. Do not lengthen
     `SCRAPE_INTERVAL`: `services/financial-scraper/src/config/env.ts` refuses
     a gap over `TRADE_WINDOW_MINUTES` (3) and the pod fails to start.
   - Network errors: the scraper NetworkPolicy allows egress to any public
     address on 443; check DNS and the node's outbound access.
4. **MySQL writes failing**: cycles fail (`ScrapeCyclesFailing`), MySQL errors
   in the logs; see [runbook-database-failover](runbook-database-failover.md).
5. **Trainer only** (`TrainerMarketDataStale` alone): the trainer logs "Stored market data unreadable: symbol skipped";
   check the scraper candle read route and the trainer ACL.

## Resolution check

`sum(increase(fs_candles_persisted_total[15m]))` and
`min(tt_last_candle_age_seconds)` falls under 900 at the next training session
(`TRAINER_INTERVAL_MS`); the alerts resolve then.

## SymbolMarketDataStale

**Severity:** L2. One symbol (label `symbol`) gets no new candle for 15
minutes. Either the whole symbol fails
(`fs_symbols_failed_total{symbol}`) or only its candles part
(`fs_snapshot_parts_failed_total{part="candles"}`, no `symbol` label: read the
logs).

```bash
# Candles persisted, failed and successful scrapes by symbol over 15 minutes
PROMQ 'sum by (symbol) (increase(fs_candles_persisted_total[15m]))'
PROMQ 'sum by (symbol) (increase(fs_symbols_failed_total[15m]))'
# The error, for the whole symbol or for its candles part only
kubectl -n $NS logs deploy/financial-scraper --since=30m   | grep -E "Symbol scrape failed|Market data part (fetch|normalization) failed" | grep <SYMBOL>
```

Read the `error` of the log line:

- **Binance error for that symbol only** (400 `Invalid symbol`: delisted or
  misspelled): fix `SYMBOLS_TO_TRACK`. Whole symbol: `Symbol scrape failed`.
- **klines endpoint failing for that symbol** (`Market data part fetch
  failed`, `part: candles`): the other parts are still kept; see the Binance
  checks above.
- **Validation error** (`Market data part normalization failed`, `part:
  candles`, e.g. `RangeError: ... must be ...`): Binance sent candles the
  normalizer refuses. A code fix; the candles are fetched again from the same
  cursor until then.
- **MySQL error**: see [runbook-database-failover](runbook-database-failover.md).

## SignalSourceStale

**Severity:** L4 (warning). A registry source (ADR-0036) has had no
successful collection for longer than its threshold (`maxAgeSeconds` in
`signal-registry.json`, else three periods of its `schedule`), with no failure
counted. A source that answers 200 with an empty list still counts as a
success: compare `fs_signal_newest_observed_timestamp_seconds` by hand for it.

- **Cron stopped**: the pod runs but the source logs neither
  "Signal collection failed" nor "Previous signal collection still running:
  tick skipped": its `schedule` is wrong or its API key is unset
  (`fs_signal_source_disabled`). Fix the registry or secret, restart.
- **Source stopped** (a tick that hangs, publisher down without error):
  raise `maxAgeSeconds` or remove the source if the stop is final.

## SignalCollectionFailing

**Severity:** L4 (warning). Only the signals of one registry source are
missing. The alert stays on for 24 hours after the last failure.

```bash
# Failures by source and result over the last day
PROMQ 'sum by (source, result) (increase(fs_signal_collections_total[1d]))'
# The error of each failed request
kubectl -n $NS logs deploy/financial-scraper --since=24h | grep "Signal collection failed"
```

By `result`:

- **`fetch_error`**: the source is down, refuses the request or cannot be
  reached, or answers 2xx with no content (202, empty body: the error gives
  status, type and size; do not bypass a bot wall). SEC EDGAR answers 403
  without contact e-mail: check that the GitHub environment secret `SIGNAL_CONTACT_EMAIL` is set and that the
  `signal-contact` ConfigMap holds it, then restart financial-scraper (it reads
  the e-mail at start).
- **`rate_limited`** (HTTP 429): the source rate-limits us. Not a
  `fetch_error`: this alert ignores it, and the ticks skipped while the
  429 quarantine lasts (`skipped_quarantine`); `SignalSourceStale` catches a
  long one. GDELT (`gdelt-legal-news`) rate-limits per IP, shared with other
  clients: one request per 6 h does not explain every 429. Lower `maxRequestsPerMinute` or move the schedule in
  `signal-registry.json`.
- **`invalid_payload`**: the source changed its format, or a feed answered 200
  with no markup or a cut XML (the error gives status, type and size when no
  markup came). Compare the logged
  error with the adapter of `src/adapters/outbound/signal-sources/` and its
  fixture; nothing is stored until the adapter is fixed.
- **`restatement_gap`**: the reread of a split asset lacks a stored session; new bars are not stored (they would mix two scales), so the price stays frozen. Manual
  realignment needed; see ADR-0093.
- **`store_error`**: MySQL refuses the writes; see
  [runbook-database-failover](runbook-database-failover.md).

**Quarantine.** After 3 consecutive ticks with a `fetch_error`, at once on
a 401 or 403 or an answer with `Retry-After`, the scraper skips the ticks
of the source (counted `result="skipped_quarantine"`, so this alert stays on)
until a deadline: 24 h at once on a 401 or 403, otherwise 1 h doubling to
24 h, never before `Retry-After`. One trial
request follows; a success closes it. Read it: gauge
`fs_signal_source_quarantined{source}` = 1 and the "Source
quarantined" log (`until`). A restart does not force a new trial (the
deadline is kept in MySQL table `source_quarantine`). Fix the cause first, or the trial fails again.

A failed collection waits for the next schedule of its source; what is lost:
[slo.md](../slo.md#losses-accepted-while-nobody-reacts).

## Backfill a signal source's history

After adding an asset, load its past in one command on the scraper pod (it shares the source quota with the crons). The source needs a `history` entry in `signal-registry.json` and an adapter that sets `observedAt` itself; otherwise the command refuses (exit 2).

```bash
kubectl -n $NS exec deploy/financial-scraper -c financial-scraper -- \
  node services/financial-scraper/dist/application/signal-backfill.js --source <id> [--asset <id>] --from 2020-01-01 --to 2026-11-01
```

Exit 1 (failure, or log `Daily quota reached`) keeps the pages stored; run the same command again to resume (reruns the same UTC day share the quota). Replay stores nothing twice.
