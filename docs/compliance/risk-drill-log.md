# Risk/Execution Drill Log

| Field | Value |
|---|---|
| **Document owner** | Project owner |
| **Purpose** | Versioned record of every kill switch drill: when, what ran, how long each step took, result |
| **Policy** | [Loss limits and kill switch policy](risk-limits-policy.md) § 7 (before paper, every quarter, before live, after any change to the service) |
| **Architecture** | [ADR-0064](../adr/0064-risk-and-execution-context-before-order-flow.md) § 5, § 9 |
| **Runbook** | [runbook-risk-execution](../operations/runbooks/runbook-risk-execution.md) |

Add one entry per drill, newest first, in the pull request that follows it. Never edit a past entry: add a correction under it. Format of [dr-exercise-log.md](dr-exercise-log.md).

## 2026-12-31 — Reconciliation and stale-data drills on the staging service (issue #5136)

| Field | Value |
|---|---|
| **Scenario** | Policy § 7, step 7: automatic triggers `stale_data` and `reconciliation`, with their alerts |
| **Environment** | Staging on local kind (`kind-trading-staging`, namespace `trading-model-staging`), `EXECUTION_MODE=paper`, release v3.17.0 (commit `d05ffefe8`), image `risk-execution@sha256:350702ef…`. One instrument (BTCUSDT), no position, no order |
| **Operator** | Agent session for the project owner; both re-arms by the project owner through the gateway (key `op-02`) |
| **Result** | **Passed** for the two triggers and their alerts. The two-symbol order flow (steps 1 to 3) was not run: no promoted model (#2809) |

| Step (UTC) | Expected | Observed |
|---|---|---|
| 14:54 Baseline | no switch | `ready: true`, no switch, gauges `risk_kill_switch` and `risk_reconciliation_mismatch` 0 |
| 15:01:54 Cut the price feed (port 3000 removed from the egress of `risk-execution-network-policy`) | price reads fail, price ages | `prices.error` at every tick; no switch below 900 s |
| 15:16:02 Stale data | symbol and global switch `stale_data` | both engaged by `system`, 14 min 8 s after the cut (price age between 891 and 906 s) |
| 15:17:04 Alert | `RiskMarketDataStale` in Alertmanager | `active`, receiver `warning-receiver`, 1 min 2 s after the switch; `KillSwitchEngaged` (symbol, global) `active` from 15:17:34 |
| 15:17:45 Restore the feed | fresh price, switch still on | price age 57 s at 15:17:57, both switches still on |
| 15:21:28 Re-arm (symbol, then global) | switch off | `kill_switch.rearmed` twice, actor `op-02`; `ready: true`, no switch |
| 15:21:47 Add a position of 0.001 BTCUSDT to `paper-ledger.json`, delete the pod (15:21:59) | mismatch found at start | 15:22:05 `reconciliation.mismatch` (`position:BTCUSDT`), global switch `reconciliation`, `ready: false`, `mismatch: true` |
| 15:23:34 Alert | `ReconciliationMismatch` in Alertmanager | `active`, receivers `critical-receiver` and `default-receiver`, 1 min 29 s after the switch |
| 15:23:38 Remove the test ledger, delete the pod (15:23:49) | no mismatch, switch still on | at 15:24:25 `ready: true`, `mismatch: false`, switch `reconciliation` still on |
| 15:26:44 Re-arm (global) | switch off | `kill_switch.rearmed`, actor `op-02` |
| 15:27:41 Resolution | drill alerts gone | none left in Alertmanager; `state.json` equal to the baseline (marks aside), network policy equal to the original, no pod restarting |

**Observations.**

- The service reads `paper-ledger.json` only at start: a change of the file on a running pod is not seen until a restart. `kubectl rollout restart` is refused by the admission policy `trading-model-spiffe` (deploy account only); the pod was deleted instead.
- `KillSwitchEngaged` was still active from the stale-data drill when the reconciliation drill started: it was not observed as a new alert for `reconciliation`.
- The second re-arm carries the reason of the first drill (`drill 5136: stale data, feed restored`): the command of the first drill was run again before the right one, which then had nothing to re-arm.
- Before the first re-arm, one attempt sent nothing (empty key) and one got 401 (`Invalid authentication token`); the cause was not established. Nothing was re-armed by them.
- `paper-ledger.json` did not exist before the drill (no fill yet); it was removed, not restored.
- The release watch of the orchestrator was paused from 15:05 to the end of the drill, at the owner's request.

## 2026-12-22 — Kill switch drill in process after the service changes of November-December (issue #4715)

| Field | Value |
|---|---|
| **Scenario** | Policy § 7, steps 1 to 8, against the service at commit `5a441f900` (automatic exit #3799, cumulative floor, `not_reconciled` on `reduce` #4525) |
| **Environment** | Paper: simulated broker (file-backed ledger), service state in files, no live key. In process, by `services/risk-execution/tests/drill/kill-switch-drill.spec.ts` (`bun run --filter risk-execution test`). No staging run: the deployed-environment steps of the 2026-11-22 entry (pod restart, admin routes through `kubectl exec`, alerts in Prometheus) were not re-run |
| **Operator** | Agent session of issue #4715, for the project owner |
| **Result** | **Passed** in process, steps 1 to 8. Not a staging drill |

| Step | Expected | Observed |
|---|---|---|
| 1 to 7 | as in the 2026-11-20 entry | as expected; switch to last cancellation 2 ms (symbol and global), intent refused after 2 ms |
| 8. Drawdown stop (0.05 BTC bought at 60 000, price to 48 000, limit 0.5 %, two reads) | global switch `drawdown`, exit order sent, position 0 | as expected; two reads to position at zero 7 ms; exit loss 608 of 100 000 (600 of price move plus costs) |

The test fails when the call to `exitPositions` is disabled (position stays at 0.05).

## 2026-11-20 — Kill switch drill before paper trading (issue #1695)

| Field | Value |
|---|---|
| **Scenario** | Policy § 7, steps 1 to 7 |
| **Environment** | Paper: simulated broker (file-backed ledger), service state in files, no live key. Run in-process by `services/risk-execution/tests/drill/kill-switch-drill.spec.ts` (`bun run --filter risk-execution test`); a restart is a new `RiskExecution` on the same files |
| **Operator** | Agent session of issue #1695, for the project owner |
| **Result** | **Passed**, all steps |

| Step | Expected | Observed |
|---|---|---|
| 1. Order flow on BTCUSDT and ETHUSDT | two fills and one resting limit order per symbol | as expected |
| 2. Per-symbol switch (BTCUSDT) | BTCUSDT intents rejected `kill_switch`, its resting order cancelled, ETHUSDT keeps filling | as expected; switch to last cancellation 2 ms |
| 3. Global switch | no new order, every open order cancelled | as expected; switch to last cancellation 2 ms, intent refused after 1 ms |
| 4. Restart | switch still on, service ready, intents refused | as expected |
| 5. Re-arm by another identity (`trader-trainer`) | refused (403) | 403, switch still on |
| 6. Manual re-arm (own identity), then BTCUSDT | trading resumes | as expected |
| 7a. Loss past the daily limit (fake price) | global switch `daily_loss` | as expected |
| 7b. Stale data (clock +16 min, no price) | global switch `stale_data` | as expected |
| 7c. Reconciliation mismatch (extra position in the paper ledger) | global switch `reconciliation`, service not ready | as expected |
| 7d. Reject storm (broker rejecting, 5 in 10 min on one symbol) | symbol switch `rejects` | as expected |

**Alerts.** Not raised by a running Prometheus: `KillSwitchEngaged`, `ReconciliationMismatch` and `RiskMarketDataStale` are checked by the promtool cases of `tests/alerts/alerting.test.yml` on the gauges the service sets (`risk_kill_switch`, `risk_reconciliation_mismatch`, `risk_market_data_age_seconds`).

**What this drill does not cover, to run on the deployed paper environment before the 30 days of paper start:** a pod restart on the cluster (PVC re-mount), the admin routes through `kubectl exec`, the alerts firing in Prometheus and reaching Alertmanager, the audit trail records of each engagement (the service writes them to its log with the mode; publishing them to the audit chain is not wired yet). Log that run as a new entry.

**Correction (2026-11-22):** engagements have been published to the audit chain since #1732.

## 2026-11-22 — Kill switch drill on the deployed paper environment (issue #1733)

| Field | Value |
|---|---|
| **Scenario** | Policy § 7: switch, pod restart with the PVC, admin routes through `kubectl exec`. `KillSwitchEngaged` replayed on 2026-11-23. Reconciliation and stale-data steps: see below |
| **Environment** | Staging on local kind (`kind-trading-staging`, namespace `trading-model-staging`), `EXECUTION_MODE=paper`, PVC `risk-execution-pvc`. Image `risk-execution@sha256:7dc9032d…`: a build of `development`, not a tagged release |
| **Operator** | Agent session of issue #1733, for the project owner (`kubernetes-admin`) |
| **Result** | **Partial**: restart, admin routes and `KillSwitchEngaged` (replayed 2026-11-23) passed; `ReconciliationMismatch`, `RiskMarketDataStale` and the two-symbol order flow not run |

| Step (UTC) | Expected | Observed |
|---|---|---|
| 22:13:28 Baseline | no switch | `risk_kill_switch` 0 (global, symbol), `ready: true` |
| 22:13:35 `scripts/risk-admin.sh engage` (global) | switch on | `engaged`; `/admin/status` shows the reason; gauge `scope="global"` 1 |
| 22:14:27 Delete the pod | new pod, same PVC, switch still on | New pod `risk-execution-54d8fd59f6-5sjcz`, same PVC uid; at 22:17:16 `/admin/status` still shows the global switch |
| 22:17:58 `engage --symbol BTCUSDT` | symbol switch added | `engaged`, both switches in `/admin/status` |
| 22:19:06 `rearm` (symbol, then global) | initial state back | `rearmed` twice; no switch; both gauges 0 |

**Alerts, first pass (2026-11-22): not observed.** The running `prometheus-0` had no `risk-execution` scrape job and no risk rule: the StatefulSet was partitioned (`partition: 1`) on the 14-day-old `prometheus-config` (`StatefulSetStuckOnOldRevision` firing). Prometheus was not rolled during the drill.

**Alert replay (2026-11-23, by hand, project owner session, `kind-trading-staging`).** Prometheus had since been rolled: `prometheus-0` on `prometheus-64877f66c8`, job `risk-execution` and rules `KillSwitchEngaged`, `ReconciliationMismatch`, `RiskMarketDataStale`, `RiskRejectRatioHigh` loaded.

| Step (UTC) | Expected | Observed |
|---|---|---|
| 04:18:16 Baseline (`risk-admin.sh status`) | no switch | `killSwitch.global` null, `ready: true`, `mode: paper` |
| 04:18:36 `risk-admin.sh engage` (global) | switch on | `{"status":"engaged"}`; log `kill_switch.engaged` 04:18:50.141Z; audit chain `chainSequence` 117123 (receivedAt 04:18:50.174Z) |
| 04:20:00 Alert | `KillSwitchEngaged` firing and in Alertmanager | Prometheus `firing` (`scope="global"`, `severity="critical"`); Alertmanager `active`, startsAt 04:20:00.022Z, receivers `critical-receiver` and `default-receiver` (1 min 24 s after the engagement, `for: 1m`) |
| 04:22:28 `risk-admin.sh rearm` | switch off | `{"status":"rearmed"}`; log `kill_switch.rearmed` 04:22:37.194Z; audit chain `chainSequence` 117126 |
| 04:23:11 Resolution | alert resolved | no `KillSwitchEngaged` active in Alertmanager; `max(risk_kill_switch)` = 0 |

Restart and admin routes passed on the first pass. `KillSwitchEngaged` reaches Alertmanager, and the audit chain keeps the engagement and the re-arm.

**Not run (Partial).** The automatic triggers of policy step 7 with their alerts `ReconciliationMismatch` and `RiskMarketDataStale`, and the two-symbol order flow (steps 1 to 3). risk-execution has no position and no order (`openOrders` 0, `positions` {}, `oldestPriceAgeSeconds` 0): no paper flow arrives yet (decision consumer #2318). Policy § 7 is not satisfied; re-run once the paper flow is wired.

**Other observations.** After the restart the pod stayed 1/2 Ready: registration to `discovery-server` was refused (`ECONNREFUSED`), while `redis-0` was in `CrashLoopBackOff` and `discovery-server` and `message-manager` were 1/2. The admin routes answered regardless.
