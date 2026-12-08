# Loss Limits and Kill Switch Policy

> **Applies to:** any order flow, paper or live (none exists today)  
> **Regulatory framework:** MiFID II Art. 17, RTS 6 Art. 12 (kill functionality) and Art. 15-17 (limits, monitoring)  
> **Architecture:** [ADR-0064](../adr/0064-risk-and-execution-context-before-order-flow.md) (Accepted, option A, owner, 2026-11-20)  
> **Last review:** 2026-11-20

> **Status: Implemented in the `risk-execution` service (paper only, simulated broker), issue #1695.** The values below are the hard ceilings of `services/risk-execution/src/domain/limits.ts` and its defaults; a configuration above them refuses to start. No live adapter exists: live execution stays forbidden until every prerequisite of ADR-0064 §9 is met. The only flag named "kill switch" elsewhere (`FEATURE_RISK_ADJUSTED_FITNESS`, [ADR-0039](../adr/0039-configuration-feature-flags.md)) changes how the GA scores agents and stops nothing. Every number below was validated by the project owner on 2026-11-20 (issue #1652).

## 1. Purpose

Bound the loss of any order flow, including the worst case where the operator is absent, and define the switch that stops it. ADR-0064 decides where these controls live; this policy sets their values, triggers and drill.

## 2. Definitions

| Term | Meaning |
|---|---|
| Allocated capital | The amount the owner assigns to the order flow, per mode (`paper`, `live`). Every limit is a percentage of it, so the limits scale with it. Changing it is a limit change (§3). |
| Equity | Cash plus open positions marked to the reference price, minus fees paid. Losses are measured on equity, realised and unrealised together. |
| High-water mark | Highest equity since the allocated capital was last set. |
| Trading day | 00:00 to 24:00 UTC. |
| Operator | The project owner, or a person the owner names in writing. The project has a single owner and no on-call rota today: naming at least one reachable operator besides the owner is a prerequisite to live trading. |
| Risk/Execution service | The component of ADR-0064 §1 that owns every order. The decision consumer and the model are outside it. |

## 3. Loss limits

| Limit | Value | Measured on | Effect when reached |
|---|---|---|---|
| Daily loss | 2 % of allocated capital | Equity at 00:00 UTC minus current equity | Global kill switch |
| Drawdown stop | 10 % of allocated capital | High-water mark minus current equity | Global kill switch; re-arming also requires the owner's review of the strategy (§4.4) |
| Cumulative loss floor | 20 % of allocated capital | Allocated capital minus current equity, whatever the re-arms | Global kill switch (`cumulative_loss`); re-arming is refused while equity is under the floor. Lift: lower `RISK_ALLOCATED_CAPITAL` by a reviewed limit change (§2) so the floor falls to the equity, then restart (the persisted cash is kept: a higher capital raises the floor and does not lift it) |
| Daily loss per symbol | 1 % of allocated capital | Loss of the symbol's position and fees since 00:00 UTC | Kill switch of that symbol |

The limits are checked on every fill and on every reference price update, and before every intent: an intent whose worst case (fill at the limit of the price band) would cross a limit is rejected (ADR-0064 §2). No order leaves without a limit price inside the band (an intent without one gets the band edge, ADR-0064 §2), so the slippage of a fill is bounded by the band. The pre-trade worst case is bounded by the price band: a gap beyond the band crosses the limit after the fill, and the switch then engages on the next check. The daily figures restart at 00:00 UTC, but a switch engaged by a limit stays on until an operator re-arms it (§4.4).

### 3.1 Global exposure cap

| Cap | Value | Measured on | Effect |
|---|---|---|---|
| Global exposure (ADR-0064 §2) | 10 % of allocated capital (lowered from 30 % by the owner on 2026-11-23, issue #2194: §6) | Sum of the notionals of all positions, open orders counted as filled | An intent that would cross it is rejected |

This cap is set here because it bounds the loss once the kill switch is on (§6). The other pre-trade caps of ADR-0064 §2 (size per order, price band, exposure per instrument, order rate) are not set by this policy: the project owner sets them in the Risk/Execution service configuration, with the same change process as below, at or below the global exposure cap.

**Change owner.** Only the project owner sets or changes a limit, the global exposure cap or the allocated capital. A change is a reviewed pull request that updates this table and the service configuration together; it takes effect at the next deployment and is recorded in the audit trail. A limit above the hard ceiling in code (ADR-0064 §2) is impossible without changing the code; a lower limit can be set at any time. The values are reviewed with the annual review of [algorithmic-trading-compliance.md](algorithmic-trading-compliance.md) (§6 item 10) and after any engagement of the drawdown stop.

## 4. Kill switch

### 4.1 Scope and effect

| Scope | Effect |
|---|---|
| Global | No new order on any symbol. Open orders are cancelled. Positions are kept unless the operator explicitly asks to close them. |
| Per symbol | Same, limited to one symbol. Other symbols keep trading within their limits. |

Closing positions is a separate, explicit operator action, never automatic: a forced market close in a fast or illiquid market can lose more than holding. Cancelling orders stays possible while the switch is on. The operator closes through the service, not at the broker (a close outside the system is a reconciliation mismatch that engages the global switch): `scripts/risk-admin.sh reduce --symbol <S> --quantity <N>` (gateway, scope `risk:admin`, the API key name is the actor in the audit trail, issue #2801) sells at most the position net of open sells, under the switch too. Every other pre-trade check applies to it (stale price, price band, order size and notional, order rate); a buy and every intent of the decision consumer stay rejected.

### 4.2 Manual triggers

| Who | How |
|---|---|
| Operator (§2) | Authenticated admin route of the Risk/Execution service (not exposed by the api-gateway, ADR-0064 §1); actor and reason recorded in the audit trail |
| Same, when the service is unreachable | Revoke the broker API key at the exchange, or delete the SPIRE entry of the service so it loses its identity (ADR-0064 §5) |

### 4.3 Automatic triggers

| Trigger | Value | Scope |
|---|---|---|
| Daily loss, drawdown stop | §3 | Global |
| Daily loss per symbol | §3 | Symbol |
| Stale market data | Reference price of a symbol (last closed candle the service reads from financial-scraper, never the caller's price) older than 15 min (the trainer's `TRAINER_MAX_DATA_AGE_MS` default); every symbol stale at once engages the global switch | Symbol, or global |
| Reconciliation mismatch | Any position or open order difference with the broker, or a balance difference above 0.1 % of allocated capital (rounding and fees), found by a reconciliation run every 5 min, at startup and after any order in state `unknown` (ADR-0064 §4) | Global |
| Reject rate | 5 broker rejections or errors within 10 min on one symbol engage that symbol; 10 within 10 min across symbols engage the global switch | Symbol, or global |
| Unreadable switch state | The service cannot read its stored state: it counts as on (fail closed, ADR-0064 §5) | Global |
| Audit event dropped | One audit event dropped by the full outbox: order or kill switch events are lost from the audit chain (ADR-0027) | Global |
| Missing switch state | No stored state at start (first install or lost volume): it counts as on until an operator re-arms (ADR-0064 §5) | Global |

Below the stale data threshold, an intent older than 1 min (its decision time; value of this policy for the maximum age of ADR-0064 §7) is rejected without engaging the switch. Price freshness is checked by `stale_price` and `price_gap`.

### 4.4 Re-arming

Re-arming is manual only, through the admin route, by an operator (§2), with a reason recorded in the audit trail. Nothing re-arms the switch automatically: not a new trading day, not a restart, not fresh data. Before re-arming, the operator checks that the cause is gone (data fresh again, reconciliation clean, rejection cause understood). After the drawdown stop, only the project owner re-arms, once the strategy has been reviewed; the high-water mark then restarts from the current equity, and the audit event records the old and new values.

## 5. Independence from the decision component

The kill switch and the limits live in the Risk/Execution service, outside the model and the decision consumer ([ADR-0064](../adr/0064-risk-and-execution-context-before-order-flow.md) §1 and §5). The decision side can neither read nor change them, so a model bug, a crash loop or a compromised consumer cannot lift a limit. The switch state survives restarts. Not a kill switch: an api-gateway control (the order path never crosses the gateway), a feature flag read at startup (ADR-0039), or `FEATURE_RISK_ADJUSTED_FITNESS`.

## 6. Operator absent: worst case

The automatic triggers stop new orders and cancel open orders; they do not close positions (§4.1). The loss of an unattended period is therefore the limit reached (2 % daily, 10 % drawdown, plus slippage between the trigger and the cancellation of open orders) **plus the loss of the positions still held**, which stay exposed to the market until an operator acts. Spot only, no leverage (ADR-0064 §2): those positions can lose at most their value at the trigger. The global exposure cap is checked on intents only (§3.1), so a price rise after the last intent can carry that value above 10 %. The bound depends on its reference:

- **Against the allocated capital: up to 20 %** with these values (drawdown stop plus global exposure cap), plus slippage and fees. At the last intent, equity was at least the allocated capital minus 10 % (the high-water mark is never below the allocated capital) and positions at most 10 %, so cash was at least 80 % of the allocated capital; with no new intent, cash does not fall, and positions cannot go below zero.
- **Against the high-water mark: no fixed percentage.** The loss is the drawdown stop plus the whole value held at the trigger, which gains since the last intent can push above the cap. Example with 100 allocated: 10 bought, the price triples (equity 120), falls until equity is 110 (drawdown stop: 20 held), then to zero: equity 90, 30 below the high-water mark, 10 below the allocated capital.

The stale data, reconciliation and reject triggers cover the cases where the loss cannot be measured. If the Risk/Execution service itself is down, no new order is sent (it is the only holder of the broker keys), but open positions stay exposed the same way: the service must therefore hold no resting order without an expiry, and its down alert pages an operator (§2).

**Decision (project owner, 2026-11-23, issue #2194): option C, no automatic reduction, global exposure cap lowered to 10 % for the first live tier.** Positions are still never closed automatically (§4.1, ADR-0064 §5 unchanged), so the worst case of an unattended period is **about 20 % of the allocated capital** (10 % drawdown stop plus 10 % of positions, plus slippage and fees), 2 000 USDT with the 10 000 of `RISK_ALLOCATED_CAPITAL`; against the high-water mark it stays without a fixed percentage. Stop orders resting at the exchange or a forced close on the drawdown stop were not chosen: they would change §4.1 and ADR-0064 §5. Raising the cap above 10 % is a limit change (§3) that must recompute this section.

**Operator present (issue #2801).** The reduction of §4.1 bounds the loss of the positions to the market move until the operator acts, plus at most the price band (1 %, ceiling 5 %) and fees on the value sold. With the 10 % cap and the 5 % order notional, a symbol at the cap closes in two orders, within the order rate. The unattended worst case above is unchanged.

## 7. Drill

| Aspect | Rule |
|---|---|
| When | Before paper trading starts; then every quarter; before live trading (a drill passed within the last 90 days, ADR-0064 §9); after any change to the Risk/Execution service, its limits or its broker adapter |
| Where | Paper environment (simulated broker or exchange testnet), never with live keys. The drill before live trading, including step 7's reconciliation mismatch, runs against the exchange testnet or the real account without orders, never against the simulated broker alone: its ledger is written by the same process, so it only catches internal bugs (ADR-0064 §9) |
| Scenario | 1. Run an order flow on at least two symbols. 2. Engage the per-symbol switch manually: that symbol stops, the other trades. 3. Engage the global switch manually: no new order, open orders cancelled. 4. Restart the service: the switch stays on. 5. Try to re-arm with an identity other than an operator: refused. 6. Re-arm manually. 7. Force each automatic trigger in turn: a loss past the daily limit (fake prices), stale data (stop the feed), a reconciliation mismatch (change the paper ledger), a reject storm (fake broker rejecting). |
| Evidence | A dated entry with: the time from trigger to the last order sent and to the last open order cancelled, the audit trail records of each engagement and re-arming, the alert raised for each automatic trigger, the restart result, and the operator. Kept in a drill log under `docs/compliance/`, in the format of [dr-exercise-log.md](dr-exercise-log.md), created with the Risk/Execution service. A failed step blocks paper or live trading until a passing re-run. |

Runbook: [runbook-risk-execution](../operations/runbooks/runbook-risk-execution.md); alerts `KillSwitchEngaged`, `ReconciliationMismatch`, `RiskMarketDataStale`; log: [risk-drill-log](risk-drill-log.md).

## 8. Status

| Control | Status |
|---|---|
| Loss limits and global exposure cap (§3) | ✅ Implemented and specified in `risk-execution` (paper); live still forbidden |
| Kill switch, manual and automatic (§4) | ✅ Implemented and specified in `risk-execution` (paper); live still forbidden. Engagements and re-arming go to the audit trail; a refused publish is kept in `risk-event-outbox.json` (`RISK_STATE_DIR`) and replayed (#2133); the owner-only re-arming after the drawdown stop compares the API key name (`risk:rearm` scope, set by the gateway in `x-actor`), not a declared actor |
| Drill (§7) | ✅ Passed 2026-11-20 in-process ([risk-drill-log](risk-drill-log.md)); to repeat on the deployed paper environment before the 30 days start (#1733) |
| Values | ✅ Validated by the project owner, 2026-11-20 (issue #1652) |
