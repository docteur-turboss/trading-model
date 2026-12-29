# Loss Limits and Kill Switch Policy

> **Applies to:** any order flow, paper (simulated broker, no real order); live forbidden  
> **Regulatory framework:** MiFID II Art. 17, RTS 6 Art. 12 (kill functionality) and Art. 15-17 (limits, monitoring)  
> **Architecture:** [ADR-0064](../adr/0064-risk-and-execution-context-before-order-flow.md) (Accepted, option A, owner, 2026-11-20)  
> **Last review:** 2026-12-29 (project owner)

> **Status (§8): paper only, simulated broker.** The values below are the hard ceilings and defaults of `services/risk-execution/src/domain/limits.ts`; a configuration above them refuses to start. Live execution stays forbidden until every prerequisite of ADR-0064 §9 is met. `FEATURE_RISK_ADJUSTED_FITNESS` is not a kill switch.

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
| Daily loss | 1 % of allocated capital (2 % until 2026-12-09, issue #3780) | Equity at 00:00 UTC minus current equity | Global kill switch |
| Drawdown stop | 3 % of allocated capital (10 % until 2026-12-09, issue #3780) | High-water mark minus current equity | Global kill switch, then automatic reduction (§4.1); re-arming also requires the owner's review of the strategy (§4.4) |
| Cumulative loss floor | 5 % of allocated capital (20 % until 2026-12-09, issue #3780) | Allocated capital minus current equity, whatever the re-arms | Global kill switch (`cumulative_loss`); re-arming is refused while equity is under the floor, or while the net losses of the last 365 rolling days reach 5 % of allocated capital (persisted daily P&L; lowering the capital does not lift this). Equity no longer rises once the positions are sold, so the floor stays until the owner reviews the stop and changes the allocated capital, and the 365-day budget then still applies; the budget is 5 % (hard ceiling), whatever the configured floor or capital |
| Daily loss per symbol | 1 % of allocated capital | Loss of the symbol's position and fees since 00:00 UTC | Kill switch of that symbol |

The limits are checked on every fill and on every reference price update, and before every intent: an intent whose worst case (fill at the limit of the price band) would cross a limit is rejected (ADR-0064 §2). Every order has a limit price inside the band (default: the band edge, ADR-0064 §2), so fill slippage is bounded by the band; a gap beyond it crosses the limit after the fill and the switch engages on the next check. The daily figures restart at 00:00 UTC, but a switch engaged by a limit stays on until an operator re-arms it (§4.4).

### 3.1 Global exposure cap

| Cap | Value | Measured on | Effect |
|---|---|---|---|
| Global exposure (ADR-0064 §2) | 10 % of allocated capital (lowered from 30 % by the owner on 2026-11-23, issue #2194: §6) | Sum of the notionals of all positions, open orders counted as filled | A buy that would cross it is rejected |

This cap is set here because it bounds the loss once the kill switch is on (§6). The other pre-trade caps of ADR-0064 §2 (size per order, price band, exposure per instrument, order rate) are not set by this policy: the project owner sets them in the Risk/Execution service configuration, with the same change process as below, at or below the global exposure cap.

**Change owner.** Only the project owner sets or changes a limit, the global exposure cap or the allocated capital. A change is a reviewed pull request that updates this table and the service configuration together; it takes effect at the next deployment and is recorded in the audit trail. A limit above the code ceiling (ADR-0064 §2) needs a code change; a lower one can be set any time. The values are reviewed with the annual review of [algorithmic-trading-compliance.md](algorithmic-trading-compliance.md) (§6 item 10) and after any engagement of the drawdown stop.

## 4. Kill switch

### 4.1 Scope and effect

| Scope | Effect |
|---|---|
| Global | No new order on any symbol. Open orders are cancelled. Positions are kept, except after a `drawdown` or `cumulative_loss` stop: the service then sells them itself by limit orders at the far end of the price band (sells, or buys covering a short; no pre-trade check). |
| Per symbol | Same, limited to one symbol. Other symbols keep trading within their limits. |

Other stops never close positions: a forced close in a fast or illiquid market can lose more than holding. Cancelling orders stays possible while the switch is on. The operator closes through the service, not at the broker (a close outside the system is a reconciliation mismatch that engages the global switch): `scripts/risk-admin.sh reduce --symbol <S> --quantity <N>` (gateway, scope `risk:admin`, the API key name is the actor in the audit trail, issue #2801) sells a long, or buys back a short, of at most the position net of the open orders of that side, under the switch too. Every other pre-trade check applies to it (stale price, price band, order size and notional, order rate); a buy that does not cover a short and every intent of the decision consumer stay rejected. During a reconciliation mismatch, or while the broker is unreachable, the reduction is rejected too (`not_reconciled`, owner decision 2026-12-20, issue #4525): the operator leaves the mismatch by the `ReconciliationMismatch` procedure of the [risk-execution runbook](../operations/runbooks/runbook-risk-execution.md) (align the store and the broker, restart, `ready: true`, re-arm). In live, an urgent close would be made at the broker, then aligned by hand the same way.

### 4.2 Manual triggers

| Who | How |
|---|---|
| Operator (§2) | Authenticated admin route of the Risk/Execution service (exposed by the api-gateway: scope `risk:admin` to engage, `risk:rearm` to re-arm, the API key name is the actor, ADR-0059); actor and reason recorded in the audit trail |
| Same, when the service is unreachable | Revoke the broker API key at the exchange, or scale the service to zero (ADR-0064 §5) |

### 4.3 Automatic triggers

| Trigger | Value | Scope |
|---|---|---|
| Daily loss, drawdown stop | §3 | Global |
| Daily loss per symbol | §3 | Symbol |
| Stale market data | Reference price of a symbol (last closed candle the service reads from financial-scraper, never the caller's price) older than 15 min (2 bars of its model when longer, up to 48 h for daily bars); every symbol stale at once engages the global switch | Symbol, or global |
| Reconciliation mismatch | Any position or open order difference with the broker, or a balance difference above 0.1 % of allocated capital (rounding and fees), found by a reconciliation run every 5 min, at startup and after any order in state `unknown` (ADR-0064 §4) | Global |
| Reject rate | 5 broker rejections or errors within 10 min on one symbol engage that symbol; 10 within 10 min across symbols engage the global switch | Symbol, or global |
| Unreadable switch state | The service cannot read its stored state: it counts as on (fail closed, ADR-0064 §5) | Global |
| Audit event dropped | One audit event dropped by the full outbox: order or kill switch events are lost from the audit chain (ADR-0027) | Global |
| Missing switch state | No stored state at start (first install or lost volume): it counts as on until an operator re-arms (ADR-0064 §5) | Global |

Below the stale data threshold, an intent older than 1 min (its decision time; value of this policy for the maximum age of ADR-0064 §7) is rejected without engaging the switch. Price freshness is checked by `stale_price` and `price_gap`.

### 4.4 Re-arming

Re-arming is manual only, through the admin route, by an operator (§2), with a reason recorded in the audit trail. Nothing re-arms it automatically (new day, restart, fresh data). The operator first checks the cause is gone (fresh data, clean reconciliation, rejection understood). After the drawdown stop, only the project owner re-arms, once the strategy has been reviewed; the high-water mark then restarts from the current equity, and the audit event records the old and new values.

## 5. Independence from the decision component

The kill switch and the limits live in the Risk/Execution service, outside the model and the decision consumer ([ADR-0064](../adr/0064-risk-and-execution-context-before-order-flow.md) §1 and §5). The decision side can neither read nor change them: no model bug or compromised consumer can lift a limit. The switch state survives restarts. Not a kill switch: an api-gateway control (the order path never crosses the gateway), a feature flag read at startup (ADR-0039), or `FEATURE_RISK_ADJUSTED_FITNESS`.

## 6. Operator absent: worst case

The automatic triggers stop new orders and cancel open orders; only the `drawdown` and `cumulative_loss` stops also sell the positions (§4.1), the others leave them exposed until an operator acts. The loss of an unattended period is the limit reached (1 % daily, 3 % drawdown, plus slippage between the trigger and the cancellation of open orders) **plus, after a daily, symbol or data stop, the loss of the positions still held**. Spot only, no leverage (ADR-0064 §2; this holds while `FEATURE_ALLOCATOR_LEVERAGE` is false, its default: the paper-only exception of the 2026-12-13 amendment needs this section recomputed before it is turned on): those positions can lose at most their value at the trigger. The global exposure cap is checked on intents only (§3.1), so a price rise after the last intent can carry that value above 10 %. The bound depends on its reference:

- **Against the allocated capital: up to 13 %** (drawdown stop plus global exposure cap, if the positions held lose all their value), plus slippage and fees. A later fall of 20 % in the positions held gives about 5 %, a fall of 30 % about 6 %.
- **Against the high-water mark: no fixed percentage:** gains since the last intent can push the value held above the cap.

The stale data, reconciliation and reject triggers cover the cases where the loss cannot be measured. If the Risk/Execution service itself is down, no new order is sent (it is the only holder of the broker keys), but open positions stay exposed the same way: the service must therefore hold no resting order without an expiry, and its down alert pages an operator (§2).

**Decision (project owner, 2026-11-23, issue #2194): option C, global exposure cap lowered to 10 % for the first live tier; its "no automatic reduction" is replaced below** (worst case with the 10 000 of `RISK_ALLOCATED_CAPITAL`: about 2 000 USDT at that date, about 1 300 USDT since the limits of 2026-12-09). Resting stop orders or a forced close were not chosen: they would change §4.1 and ADR-0064 §5. Raising the cap above 10 % is a limit change (§3) that must recompute this section.

**Decision (project owner, 2026-12-09, issue #3780, [ADR-0095](../adr/0095-portfolio-loss-limit-five-percent.md)): the owner accepts at most 5 % of loss of the total capital per year.** First step, applied: drawdown stop 3 %, cumulative loss floor 5 %, daily loss 1 % (defaults of the service). Second step, implemented in #3799: automatic reduction after a `drawdown` or `cumulative_loss` stop, hard ceilings at these values, re-arming refused while the losses of the last 365 days reach 5 %. The exit loss per stop is to be measured by the paper drill (abandon criterion of the ADR: above 0.5 % of capital on 2027-02-28).

**Operator present (issue #2801).** The exit uses the last mark; a symbol whose mark is stale (stale data threshold above) is not sold, logged `exit.deferred`, and retried at each tick until a fresh mark (issue #4711). The reduction of §4.1 bounds the loss of the positions to the market move until the operator acts, plus at most the price band (1 %, ceiling 5 %) and fees on the value sold. With the 10 % cap and the 5 % order notional, a symbol at the cap closes in one exit order for its whole quantity. The unattended worst case above is unchanged.

## 7. Drill

| Aspect | Rule |
|---|---|
| When | Before paper trading starts; then every quarter; before live trading (a drill passed within the last 90 days, ADR-0064 §9); after any change to the Risk/Execution service, its limits or its broker adapter |
| Where | Paper environment (simulated broker or exchange testnet), never with live keys. The drill before live trading, including step 7's reconciliation mismatch, runs against the exchange testnet or the real account without orders, never against the simulated broker alone: its ledger is written by the same process, so it only catches internal bugs (ADR-0064 §9) |
| Scenario | 1. Run an order flow on at least two symbols. 2. Engage the per-symbol switch manually: that symbol stops, the other trades. 3. Engage the global switch manually: no new order, open orders cancelled. 4. Restart the service: the switch stays on. 5. Try to re-arm with an identity other than an operator: refused. 6. Re-arm manually. 7. Force each automatic trigger in turn: a loss past the daily limit (fake prices), stale data (stop the feed), a reconciliation mismatch (change the paper ledger), a reject storm (fake broker rejecting). 8. Force a `drawdown` stop with a position held: the service sells it, and the exit loss (equity before the stop minus after the sale) is logged. |
| Evidence | A dated entry with: the time from trigger to the last order sent and to the last open order cancelled, the audit trail records of each engagement and re-arming, the alert raised for each automatic trigger, the restart result, and the operator. Kept in a drill log under `docs/compliance/`, in the format of [dr-exercise-log.md](dr-exercise-log.md), created with the Risk/Execution service. A failed step blocks paper or live trading until a passing re-run. |

Runbook: [runbook-risk-execution](../operations/runbooks/runbook-risk-execution.md); alerts `KillSwitchEngaged`, `ReconciliationMismatch`, `RiskMarketDataStale`; log: [risk-drill-log](risk-drill-log.md).

## 8. Status

| Control | Status |
|---|---|
| Loss limits and global exposure cap (§3) | ✅ Implemented and specified in `risk-execution` (paper); live still forbidden |
| Kill switch, manual and automatic (§4) | ✅ Implemented and specified in `risk-execution` (paper); live still forbidden. Engagements and re-arming go to the audit trail; a refused publish is kept in `risk-event-outbox.json` (`RISK_STATE_DIR`) and replayed (#2133); the owner-only re-arming after the drawdown stop compares the API key name (`risk:rearm` scope, set by the gateway in `x-actor`), not a declared actor |
| Drill (§7) | ⚠️ Passed in process, last on 2026-12-22 ([risk-drill-log](risk-drill-log.md)); partial on the deployed paper environment (2026-11-22, #1733): the reconciliation and stale-data steps (#5136) and the two-symbol order flow (#2809) remain to run there before the 30 days start |
| Values | ✅ Validated by the project owner, 2026-11-20 (issue #1652); global exposure cap lowered 2026-11-23 (issue #2194), loss limits lowered 2026-12-09 (issue #3780); reviewed 2026-12-29 |
