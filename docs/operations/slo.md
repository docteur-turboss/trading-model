# Service Level Objectives (SLO)

## SLIs

The HTTP SLIs exclude `/ping`, `/health/ready` and `/metrics` (alert
rules and dashboards).

### 1. API Availability

Proportion of `http_requests_total` whose status is not 5xx.

### 2. API Latency (P95)

95th percentile of `http_request_duration_seconds`, every response included
(add `{status_class="2xx"}` for successes only).

### 3. Message Delivery Success Rate
Successful deliveries over successes plus dead letters, measured by the bus
library of each subscriber: a message still retrying is not yet counted.

### 4. Training Completion Rate

Successful sessions over all sessions of trader-trainer.

### 5. Data Freshness

- **Definition:** Age of the newest candle financial-scraper persists.
- **Measurement:** Prometheus `fs_candles_persisted_total`, alert `MarketDataStale` (no candle persisted). `TrainerMarketDataStale` (`tt_last_candle_age_seconds`, sampled at each 4 h session) only tells that the trainer cannot read what is persisted: it is not the SLI.
- **Source:** financial-scraper.

## SLOs

Window "none": no rule measures the target over a period; only the alert thresholds are watched.

| SLI                 | Target   | Window | Alerts |
| ------------------- | -------- | ------ | ------ |
| Availability        | ≥ 99%    | 30d    | fast: 5xx > 14.4% over 1h and 5m (14.4x); slow: > 6% over 6h and 30m (6x) |
| Latency P95         | ≤ 2s     | none   | fast: P95 > 5s over 5m; slow: P95 > 3s over 1h (single window) |
| Message Delivery    | ≥ 99.5%  | none   | `MessageDeliveryLowSuccessRate`: < 99.5% over 5m (no slow burn) |
| Training Completion | ≥ 99%    | none   | `TrainingCompletionRateLow` (warning): < 95% over 12h; `TrainingCompletionRateCritical` (warning): < 50% over 12h (no slow burn) |
| Data Freshness      | ≤ 15 min | none   | `MarketDataStale`: no candle persisted over 15m, for 5m (fires at 20 min) |

The Message Delivery and Training SLOs have no slow-burn alert: their traffic is low and bursty, so a 1h ratio flaps (a slow burn needs a minimum-volume guard first).

The burn-rate rules and the budget read the recording rules `slo:sli_error:ratio_rate{5m,30m,1h,6h,30d}`, which fall back to the blackbox probe failure rate of the same `job` when a service receives no requests (full outage); `ratio_rate30d` is the 5xx summed over the requests summed on 30 days (`source="http"`), and the 30-day probe failure rate of a service that went down (`source="probe"`), so the alert tells which one drains the budget.

Availability alerts are multi-window: the long and the short window must both exceed the burn rate times the 1% budget (about 7 h 12 min over 30 days). A quantile has no budget to burn, so latency alerts are single-window.

## Outside working hours

Owner decision (issue #1613, option B): no backup person and no paging
escalation; the losses below are accepted.

- **Covered hours:** Monday to Friday, 09:00-19:00 Europe/Paris, public
  holidays excluded. Inside them, the targets of
  [on-call.md](on-call.md#responsibilities) apply (15 min L1, 1 hour L2).
- **Outside them:** best effort. Pushover repeats a `critical` alert
  until it is acknowledged (at most 3 h per page), but nobody is expected to answer. Target: reaction
  at the start of the next covered period (Monday 09:00 for a Friday-night
  incident), so an incident can last up to about 62 hours (Friday 19:00 to
  Monday 09:00).
- **Error budget:** time lost outside covered hours counts against the SLOs
  above like any other time. A night incident that burns more than the budget
  policy allows triggers the same steps (no freeze on staging). Hence the 99%
  target (issue #2735).

### Losses accepted while nobody reacts

A collection that does not run is not caught up later, except where the
source itself returns a window wider than the outage. Lost data is lost for
good (point-in-time sources, ADR-0036).

| Data | Lost when the outage lasts longer than | Why |
| ---- | -------------------------------------- | --- |
| `nws-kansas-wheat-belt` | 1 hour (each missed hourly run) | latest observation only |
| `twelvedata-daily-prices` | 10 sessions of missed runs, about 2 weeks (01:30 UTC, Tuesday to Saturday) | `outputsize=10`: the last 10 sessions, each run re-reads them (same id, stored once); `signal-backfill` reloads older ones |
| Binance trades, order books, tickers | any outage | snapshots of the moment, no history fetched |
| `ecb-*` | 5 observations (about a week for daily series) | `lastNObservations=5` |
| `nasa-power-crop-regions`, `wikipedia-pageviews`, `federal-register-documents` | 7 days | window `{date-8}` to `{date-1}` |
| `cftc-cot-legacy`, `eia-weekly-energy` | 5 weeks | last 5 reports |
| `treasury-par-yield-curve`, `sec-edgar-*`, `fred-us-macro`, `eurostat-*`, `dvf-commune-sales` | not lost within a weekend | the source returns the whole year, series or file |
| `federal-reserve-press-releases` | until an item leaves the feed | the feed lists the latest releases only |
| `courtlistener-dockets` | until a docket leaves the newest page, 14 days at most | the request reads the newest page of the filings of the last 14 days |
| `sec-litigation-releases` | until an item leaves the feed | the feed lists the latest releases only |
| `eur-lex` | until an item leaves the feed | each feed lists the latest 100 acts only |
| Binance candles | not lost | each series restarts from its newest stored candle (`market_candles`) |

The table follows `services/financial-scraper/src/config/signal-registry.json`:
a new source gets a row here. Only `twelvedata-daily-prices` has a `history`
block: `signal-backfill` cannot recover a gap of another source.

## Error Budget Policy

Availability only: it is the one SLO with a measured budget.

**Staging** (paper, no real capital; owner decision, issue #5139): no freeze.
`SLOErrorBudgetLow` asks for a review of the cause, releases go on.

**Production, or real capital** (none today, ADR-0098):

1. **Budget remaining > 50%:** Proceed with normal deployments.
2. **Budget 20–50%:** Freeze non-critical features; prioritise reliability work.
3. **Budget < 20%:** Full freeze on all changes except critical bug fixes and
   rollbacks. Mandatory postmortem.
