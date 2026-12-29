# Runbook: Risk/Execution Kill Switch, Reconciliation, Stale Prices

**Severity:** L1 (`KillSwitchEngaged`, `ReconciliationMismatch`), L2 (`RiskRejectRatioHigh`, `RiskMarketDataStale`, `RiskTickFailing`, `RiskIntentSlow`)
**Decision:** [ADR-0064](../../adr/0064-risk-and-execution-context-before-order-flow.md) · **Policy:** [risk-limits-policy](../../compliance/risk-limits-policy.md) · **Drill log:** [risk-drill-log](../../compliance/risk-drill-log.md)

Paper only. The switch state is in `/data/risk-execution/state.json` on its PVC; only an operator re-arms it.

## Operate the service

`scripts/risk-admin.sh status` runs `GET /admin/status` from the pod. Engage, reduce and re-arm go through the gateway with an API key (`RISK_ADMIN_URL` = edge-proxy base URL, `RISK_ADMIN_KEY`): scope `risk:admin` to engage or reduce, `risk:rearm` to re-arm. The key name is the recorded actor; the owner is the key named `RISK_OWNER_ACTOR` (default `op-02`). With the gateway down, only `risk-admin.sh engage --local ...` works (`kubectl exec`, actor `break-glass`); re-arm and reduce need the gateway.

```bash
bash scripts/risk-admin.sh status
# Engage (global, or add --symbol BTCUSDT):
bash scripts/risk-admin.sh engage --reason "<why>"
# Re-arm, after checking that the cause is gone:
bash scripts/risk-admin.sh rearm --reason "<what you checked>"
# Reduce a position, under the switch too (sell, at most the position net of open sells, policy §4.1):
bash scripts/risk-admin.sh reduce --symbol BTCUSDT --quantity 0.5
```

Service unreachable, last resort: revoke the broker API key at the exchange, or scale `risk-execution` to zero (ADR-0064 §5). After a `drawdown` or `cumulative_loss` stop the service sells by itself (policy §4.1): do not `reduce` or sell at the broker in parallel (reconciliation mismatch, and a double sale in live). For any other stop, decide the close explicitly and use `reduce` rather than the broker (a close at the broker engages the switch on reconciliation).

## KillSwitchEngaged

1. `GET /admin/status`: `killSwitch.global` / `killSwitch.symbols` name the reason: `daily_loss`, `daily_loss_symbol`, `drawdown`, `cumulative_loss`, `stale_data`, `reconciliation`, `rejects`, `state_missing`, `state_unreadable`, `audit_outbox_overflow`, `operator`.
2. Check the cause is gone, then re-arm (policy §4.4):
   - `daily_loss`, `daily_loss_symbol`: the limit restarts at 00:00 UTC but the switch does not; re-arm after review.
   - `drawdown`: only the owner (`RISK_OWNER_ACTOR`) re-arms, after reviewing the strategy.
   - `stale_data`, `reconciliation`, `rejects`: see the sections below.
   - `state_missing`: no `state.json` at start. After a volume loss, restore it first (`restore-k8s.sh --components risk --until <instant of the loss>`: later dumps hold the new empty state); on a first install, or with no usable backup, re-arm (the `deploy.yml` gate does not roll back on it).
   - `state_unreadable`: the state file cannot be read and **cannot be re-armed**. Restore the last backup taken before the corruption (`restore-k8s.sh --components risk --until <instant of the corruption>`: later dumps hold the unreadable file), or copy `state.json` and `paper-ledger.json` out of the pod (`kubectl cp`), then either repair `state.json` from that copy, or remove both files together (state and paper ledger start flat, switch on `state_missing`), then restart the pod.

## ReconciliationMismatch

The service state and the broker differ (a position, an open order, or a balance beyond 0.1 % of allocated capital). The service never fixes its store: the global switch is on and `status` reports `ready: false` (the pod stays in the Service, the admin routes stay reachable). `risk-admin.sh reduce` is refused (`not_reconciled`) until the mismatch is gone (issue #4525): follow the steps below first.

1. Read the `reconciliation.mismatch` log line (`diffs`: `position:<symbol>`, `open_orders`, `balance`).
2. Paper mode: compare `state.json` and `paper-ledger.json`. Someone or something changed one of them (restore of one file only, manual edit, crash between the two writes of a fill).
3. Copy both files out of the pod (the newest backup may be older than the mismatch), decide which side is right, make the other file match it (or remove both together to start flat), restart the pod, check `ready: true`, then re-arm.
4. Broker unreachable instead (`reconciliation.error` log line, intents rejected `not_reconciled`): no switch; the service retries at every tick.

## RiskRejectRatioHigh

More than 50% of the intents were rejected over 15 min (no alert without traffic). Dashboard `risk-execution`: panel "Rejects by reason" names the cause.

1. `price_band`, `price_gap`, `stale_intent`: the decision consumer sends prices far from the market or old decisions; check it. `stale_price`: the service cannot read a price newer than 15 min from financial-scraper; check the feed ([runbook-market-data-stale](runbook-market-data-stale.md)). `price_jump`: the price read jumped more than 10 times the price band from the last one and no later read has confirmed it yet, operator reductions included; check the feed.
2. `global_exposure`, `instrument_exposure`, `loss_limit_*`: a limit is close (panels "Exposure" and "Daily loss"); this is the limit working, check the strategy.
3. `not_reconciled`, `kill_switch`: see the sections above.

## DecisionIntentsRejected

Three or more intents of the decision consumer rejected in 4 days with the same `reason` label: a pattern, not noise. The alert stays on until fewer than three remain in the window.

1. Read the `Intent rejected by risk-execution` log lines of `decision-consumer` (symbol, model, reason).
2. `price_band`, `price_gap`, `price_jump`: the bar read from financial-scraper is far from the price risk-execution reads; check the feed ([runbook-market-data-stale](runbook-market-data-stale.md)).
3. `stale_intent`: the intent is dated at its decision time, so the call decision-consumer → risk-execution took more than 1 min, or the decision-consumer clock is more than 5 s ahead of (or 1 min behind) the risk-execution clock; check the latency and the node clocks, not the feed.
4. `instrument_exposure`, `global_exposure`, `max_quantity`: the size of the model exceeds a limit of risk-execution (usual cause: limits tighter than the model's cap); the limit stays, lower `PROMOTED_MODELS` by a PR if the model is the cause.

## DecisionPassFailing

A decision pass or a promoted model of decision-consumer failed (`decision pass failed` log line or a model error, `decision_skipped_total{reason="error"}`); no intent is decided while it repeats.

1. Read the `decision pass failed` or `Decision failed` error in the `decision-consumer` logs (`Decision failed` is written once, at the start of the failure, possibly well before the alert window).
2. Fix the cause (feed, trainer or risk-execution unreachable, bad `PROMOTED_MODELS`); the next tick retries by itself.

## DecisionPassStalled

No decision pass of decision-consumer ended for 30 minutes while the service is up: a pass never resolves (feed, trainer or risk-execution call without answer); the next ticks are skipped while it runs.

1. Read the last `decision-consumer.tick` lines in the `decision-consumer` logs and the state of its dependencies.
2. Restart the pod to release the stuck pass, then fix the call that hangs.

## DecisionHighWaterLost

Redis lost `trading-model:decision-consumer:hwm:<version>` while `hwm-current` still names that version of `allocator.default`: the hierarchy decides nothing (a lower peak would loosen the drawdown limit, ADR-0076 §8).

Same skip when the replayed window (`DECISION_WINDOW_BARS`) starts after the stored bar, e.g. after a stop longer than the window: nothing resets the state. Promote a new allocator version (a new version starts at 1).

## DecisionModelSkipping

A promoted model decides nothing: `DecisionModelRefused` (refused at load, until a new version) or `DecisionModelSkipping` (every pass skipped for 2 h). The `Promoted model skipped` warn line of `decision-consumer` names the symbol, version and reason.

1. Refusal (`not-admissible`, `weights-refused`, `incompatible-features`, `signals-incomplete`...): promote another version in `PROMOTED_MODELS` by a PR.
2. `missing-bar`, `gap`, `inconsistent-bar`: check the feed ([runbook-market-data-stale](runbook-market-data-stale.md)); `signals-unavailable`: check the signals route of financial-scraper.

## RiskMarketDataStale

A price older than 15 min (2 bars of its model when longer): that symbol is switched off, the global switch when every priced symbol is stale. An instrument never priced is not stale. Below that threshold, an intent decided more than 1 min ago (`referenceAt`, its decision time) is rejected without engaging anything.

1. The service reads the last closed candle of each instrument from financial-scraper at every tick: check the `prices.error` log lines, then [runbook-market-data-stale](runbook-market-data-stale.md) for the feed.
2. When fresh prices flow, re-arm the symbol (and the global switch if engaged).

## RiskDrawdownApproaching

`risk_drawdown_ratio` (drawdown from the high-water mark over `drawdownPct` × allocated capital) stayed above 0.7 for 5 min. At 1 the kill switch engages by itself and only the owner re-arms it.

1. Read `GET /admin/status` (`equity`, positions) and the `risk_equity` gauge: which positions lose.
2. Decide before the limit: engage a symbol switch by hand, or let the stop act.

## ModelDrawdownAboveTest

`risk_model_drawdown_ratio` (fall of the promoted model's P&L from its peak) stayed above `risk_model_test_drawdown_ratio` (its test `maxDrawdown`) for 15 min. An approximation: the test run used all of its cash.

1. Read `risk_model_pnl` and `GET /admin/status` (`models`): is the loss steady or one bad fill?
2. Past the paper-phase exit criterion (ADR-0064 §9) this is a reason not to leave paper. Demotion stays a manual decision: engage a symbol switch, or ask trader-trainer for another version.

## RiskTickFailing

The periodic tick threw for 5 min (`risk tick failed` log line): state is no longer persisted.

1. Read the `risk tick failed` error: PVC full or read-only (`df` in the pod), broker unreachable, state file unwritable. `state write timeout` (slow or stuck volume): `status` reports `ready: false` and nothing is written until that write settles (`state.write_error` log line if it failed), then resumes; a write that never settles needs the volume fixed, then a restart.
2. Fix the cause, then check `GET /admin/status`. Copy `state.json` out of the pod before restarting (the newest backup may be older).

## RiskIntentSlow

p95 of `submitIntent` over 1 h is above 2.5 s. At 5 s decision-consumer gives up and retries at its next pass.

1. Check the model manifest read on the artifact volume (`TRAINER_MODEL_DIR`, `trainer-checkpoints-pvc` mounted read-only, [ADR-0089](../../adr/0089-model-readers-mount-the-artifact-volume-read-only.md)): `admission.error` log lines (deadline exceeded or read failed), slow or stuck volume.
2. Check what runs in the intent queue: state writes (PVC latency, `df` in the pod), price read from financial-scraper, broker calls (`broker.error` log lines). An intent also waits there behind the risk tick.

## RiskOutboxPending

Events the bus refused wait in the outbox file (gauge `risk_outbox_pending`, `risk outbox replay stopped` log line) and replay at every tick; past 1000 the oldest is dropped.

1. Find why the bus refuses: Redis down, or an ACL error (`WRONGPASS`, `NOPERM` in the `risk outbox replay stopped` error).
2. Fix the bus. The next tick replays the file and the gauge returns to 0.

## RiskOutboxDropped

The outbox hit 1000 events: the oldest were dropped (`risk outbox full: oldest event dropped` error log, counter `risk_outbox_dropped_total`). Those order or kill switch events are missing from the audit chain (ADR-0027). The global kill switch is engaged (reason `audit_outbox_overflow`, unless it was already on).

1. Read the `dropped` field of each log line: it holds the full event (topic, fields, `eventId`).
2. Fix the bus as in [RiskOutboxPending](#riskoutboxpending).
3. Record the lost events (order transitions, kill switch changes) in the incident log; they cannot be replayed.
4. Once `risk_outbox_pending` is 0, re-arm by hand (policy §4.4). Re-arming while the outbox is still full engages the switch again.

## Drill

Before paper trading, every quarter, before live and after any change to the service, its limits or its broker adapter: run the scenario of policy §7 (`services/risk-execution/tests/drill/kill-switch-drill.spec.ts` for the code path) and log the result in [risk-drill-log](../../compliance/risk-drill-log.md). A failed step blocks paper and live trading until a passing re-run.
