# ADR-0064: Risk and Execution Context, Independent of the Model, Required Before Any Order Flow

**Status:** Accepted
**Date:** 2026-11
**Verified by:** `services/risk-execution/tests/unit/risk-execution.pre-trade.spec.ts`, `services/risk-execution/tests/unit/risk-execution.order-lifecycle.spec.ts`, `services/risk-execution/tests/unit/risk-execution.kill-switch.spec.ts`, `services/risk-execution/tests/unit/risk-execution.accounting.spec.ts`, `services/risk-execution/tests/unit/risk-execution.safeguards.spec.ts` (reconciliation, stale data, paper/live lock), `services/risk-execution/tests/drill/kill-switch-drill.spec.ts` (policy §7 drill, logged in docs/compliance/risk-drill-log.md), `deploy/helm/trading-model/values.yaml` (risk-execution stays one pod in Recreate, §10; no values set `DEPLOYMENT_ENV=production` while there is no production target, ADR-0098), `tests/alerts/alerting.test.yml`, `bun run api:check` (routes stay out of PUBLIC_ROUTES), `bun run deps:check`, `tests/contract/decision-consumer-routes.spec.ts` (the intent of the decision consumer reaches the intents route, ADR-0087)
**Amended (issue #2689):** an intent carries its decision time, no longer the time of its price (§1, §7); the maximum age of 1 min applies to the decision, price freshness stays with `stale_price` and `price_gap`.
**Amended (issue #3589):** the checks (`price_gap`, band, marketable limit) and the paper fill of a daily model use the freshest mark known to the service (the tick's), not the last daily close, which stays the decision price (§7).
**Amended (issue #5396):** risk-execution also reads the scraper registry (`ScraperSignalHistory.assets` of model-runtime, route `SCRAPER_API.assets`, same ACL as §7) at start and every 15 min, for the sector of each position in `RISK_API.portfolio` (alias `binance`, ADR-0076); the last read is kept in `RISK_STATE_DIR/sectors.json` and served while the scraper is unreachable. Display only: no order path reads it, a failure never blocks an order nor the service.
**Amended (issue #3354):** an `unknown` or `cancel_requested` order absent from the paper ledger is `expired`; `acknowledged` may become `broker_rejected` (§3).
**Amended 2026-12-13** (owner decision, #4179): leverage and a short hedge are allowed by [ADR-0076](./0076-multi-asset-trainer-shared-encoders-and-agent-hierarchy.md) §8, behind `FEATURE_ALLOCATOR_LEVERAGE` (default false, #4188), in the simulator and the simulated paper broker only; live stays spot only (§2). `risk-execution` keeps its own limits, each with a hard ceiling in code, whatever a manifest carries. Until #4188 ships, and while the flag is false, its `short_selling` and `leverage` checks apply as written.
**Amended (issue #4525):** during a reconciliation mismatch, or while the broker is unreachable, the operator reduction is rejected `not_reconciled` like any intent; the mismatch is left by aligning the store and the broker (runbook `ReconciliationMismatch`), and in live an urgent close would be made at the broker, then aligned by hand (§4, §5; owner decision 2026-12-20, option B).
**Related:** [ADR-0049](./0049-downstream-context-for-models-and-signals.md) (downstream context, options B and C), [ADR-0030](./0030-mt4-point-in-time-features-and-success-criteria.md) (walk-forward criteria, paper trading), [ADR-0011](./0011-spiffe-workload-identity.md) (identities), [ADR-0016](./0016-shared-contracts-ownership.md) (shared contracts), [ADR-0039](./0039-configuration-feature-flags.md) (flags), [ADR-0027](./0027-audit-chain-verification-and-anchoring.md) (audit trail), [ADR-0029](./0029-orphan-subsystems-retired-and-reachability-gate.md) (no unreachable code), [ADR-0061](./0061-n-1-compatibility-of-public-api-and-bus-messages.md) (N-1 messages)

**Decision (owner, issue #1652, 2026-11-20):** option **A** (dedicated `risk-execution` service, section 8); the proposed values of the [loss limits and kill switch policy](../compliance/risk-limits-policy.md) are kept as they are; the paper broker is the simulated broker (internal paper ledger), not the exchange testnet (section 6). Accepting this ADR added no code by itself (ADR-0029); the `risk-execution` service (issue #1695) implements sections 1 to 7 with the simulated broker only. **Live execution stays forbidden** until every prerequisite of section 9 is met and the `**Verified by:**` line names the specs and drills of the service.

## Context

When written, the platform had no order chain: of signal → decision → sizing → pre-trade checks → submission → acknowledgement → fill → position, only the decision existed, inside the trainer simulator.

- [ADR-0049](./0049-downstream-context-for-models-and-signals.md) (Accepted: option B, offline) defines the contract of a model consumer but says "Live execution is out of scope" and sets no risk layer. A consumer that executes (its option C) would start from nothing and expose 100 % of the allocated capital.
- The only "kill switch" in the code is a fitness flag (`FEATURE_RISK_ADJUSTED_FITNESS`, ADR-0039): it changes how the GA scores agents and stops nothing.
- `docs/compliance/algorithmic-trading-compliance.md` §6 suggested pre-trade checks as "order validation middleware in api-gateway" and a kill switch as a "circuit breaker webhook at gateway level". The gateway only proxies the `PUBLIC_ROUTES` of external callers and calls services with its own SVID; an order sent service to service never crosses it, so a control placed there is bypassed by design.

The audit of trading risk (2026-11-11, score 9/100) rated the execution controls 0 to 10/100. This ADR fixes the architecture of the layer that must exist before any order flow, paper or live. The loss limits (daily loss, drawdown) and the global exposure cap belong to the [loss limits and kill switch policy](../compliance/risk-limits-policy.md) (issue #882), not here; the other pre-trade caps of section 2 are set by the project owner in the service configuration.

## Decision

"Drill" means a scripted exercise on the paper environment whose result is recorded in a runbook.

### 1. A Risk/Execution context separate from the model and from the decision consumer

| Aspect | Rule |
| --- | --- |
| Control | One component owns every order: it receives order intents, applies sections 2 to 7, talks to the broker, and keeps the order and position state. Nothing else holds broker credentials or sends an order. |
| Location | Its own process (a service, `risk-execution`), its own SPIFFE identity and ACL (ADR-0011), its own durable store. The decision consumer (ADR-0049 option B or C) and the model never call the broker: they send an intent (instrument, side, quantity, limit price, reference price, decision time (*amended by issue #2689: before, the time of the price*), decision id, source model symbol and version) to this service. The intent's reference price is only compared with the price the service reads itself (section 7): no check, mark or fill uses it (issue #2185). The intent and order event types go in `@trading-model/contracts` (ADR-0016) and follow the N-1 rule (ADR-0061). |
| Trigger | Every order, without exception. The service ACL accepts intents, and reads of the paper position (`GET /positions/:symbol`, ADR-0087 §3), only from the decision consumer identity; the gateway never exposes its routes (`PUBLIC_ROUTES` excluded), except the operator routes: the two kill switch routes (amendment, issue #2131: `POST /v1/risk-execution/admin/kill-switch` and `.../rearm`, scopes `risk:admin` to engage and `risk:rearm` to re-arm, issue #2797), the reads of the portfolio, of its daily statement and of the risk state (amendments, issues #5206, #5207 and #5208: `GET /v1/risk-execution/portfolio`, `/portfolio/history` and `/risk-state`, scope `read`, no order flow) and the reduction of a position (amendment, issue #2801: `POST /v1/risk-execution/admin/reduce`, scope `risk:admin`, section 5). |
| Proof | Spec: an intent from any other SPIFFE ID gets 403. `api:check` keeps its routes out of `PUBLIC_ROUTES` but the three operator routes and the two reads. Review: no broker client or credential outside the service (`deps:check` and a grep gate on the broker host and key names). |

The model can be wrong, retrained or replaced at any time; the limits must hold whatever it outputs. A separate process means a model bug, a crash loop or a compromised decision consumer cannot lift a limit or reach the broker.

### 2. Mandatory pre-trade checks

Every limit has a hard ceiling in code that configuration cannot raise, and a configured value at or below it. The configuration is validated at startup (Zod, like every service config): a missing or out-of-range value refuses to start (fail closed). Every check runs before the order is written as `accepted`; any failure rejects the intent with a reason code, records it, and sends nothing.

| Check | Rule | Trigger | Proof |
| --- | --- | --- | --- |
| Admitted model | The intent names its source model (symbol and version) and that model's symbol is the intent's symbol, or `allocator.default` (the promoted allocator of ADR-0076 §8, any instrument of the list); rejected unless that model's manifest has `admission.admissible: true` (ADR-0069). Applies even when the decision consumer already filters (ADR-0049 §1.4) | Every intent | Spec: intent from a non-admissible model rejected |
| Allowed instruments | Allow-list of symbols; anything else rejected. Spot only: margin, futures and short selling need their own ADR | Every intent | Spec: unlisted symbol rejected |
| Max size per order | Quantity and notional (quantity × order price: the limit, or the marketable limit) caps per instrument | Every intent | Spec: cap + 1 rejected, cap accepted; config above the hard ceiling refuses to start |
| Price band | Limit price within a band around the reference price; no order without a reference price; no market order: an intent without a limit price is sent at the marketable limit the service computes from the price it reads (buy × (1 + band), sell × (1 − band)), and every amount is checked at that limit (issue #2803) | Every intent | Spec: price outside the band rejected; missing reference rejected; an intent without a limit is sent at the band edge |
| Exposure per instrument | Position after fill (open orders counted as filled) ≤ cap | Every intent | Spec with open orders pending |
| Global exposure | Sum of notionals across instruments ≤ cap | Every intent | Spec across two instruments |
| Leverage | Exposure / equity ≤ 1 (spot, no borrowing) until an ADR allows more | Every intent | Spec |
| Balance | Available balance, minus what open orders reserve, covers the order and its fee | Every intent | Spec with a reserved balance |
| Duplicates | Same client order id rejected; same instrument, side and quantity within a short window rejected unless the intent says otherwise | Every intent | Spec: replayed intent rejected, no second broker call |
| Order rate | Max orders per instrument and globally per time unit (RTS 6, quote stuffing) | Every intent | Spec with a fake clock |
| Kill switch and halts | Rejected while the kill switch (section 5) or a halt (section 7) is on, except an operator reduction (section 5) under the switch | Every intent | Spec |

### 3. Order lifecycle, idempotency, acknowledgement

| Aspect | Rule |
| --- | --- |
| States | `received` → `rejected` (pre-trade) or `accepted` → `submitted` → `acknowledged` or `broker_rejected` or `unknown` (an `acknowledged` order may still become `broker_rejected`) → `partially_filled` → `filled`; `cancel_requested` → `cancelled`; `expired`. Transitions are a closed table in the domain; any other transition is an error. Only `rejected`, `broker_rejected`, `filled`, `cancelled` and `expired` are final. |
| Idempotency key | The client order id is derived from the decision id and written in the order store (unique key) **before** submission. It is sent as the broker client order id (Binance `newClientOrderId`). A retry after a crash or timeout reuses the same id. |
| Acknowledgement | A submission without an answer within the timeout goes to `unknown`. An `unknown` order is never resent: the service queries the broker by client order id and resumes from what the broker says. Paper only: the ledger is the whole broker, so an `unknown` or `cancel_requested` order absent from it was never received and is `expired`; a live broker never settles one this way. |
| Partial fills | Each fill updates the position from the broker fill (quantity, price, fee), never from the requested quantity. The remainder stays open until filled, cancelled or expired. |
| Rejection, cancellation | A broker rejection is final for that client order id. Cancellation is always allowed, including while the kill switch is on. |
| Record | Every transition is published as an event and kept by audit-logger in the hash chain (ADR-0027), with the mode (`paper` or `live`). |
| Proof | Specs: transition table (every illegal transition fails), crash during submission then restart (same client order id, one broker order), timeout to `unknown` then broker query (no resend), partial fills summed from fills. Drill: kill the pod during submission on paper, check one order at the broker. |

### 4. Reconciliation with the broker, stop on mismatch

| Aspect | Rule |
| --- | --- |
| Control | Compare positions, balances and open orders of the service store with the broker account. |
| Location | Inside the Risk/Execution service, the only holder of the broker credentials. |
| Trigger | At startup, before accepting any intent (intents are refused `not_reconciled` until the first reconciliation passes); periodically (interval set by the [policy](../compliance/risk-limits-policy.md)); after every `unknown` order. |
| On mismatch | Any difference beyond a tolerance (rounding, fees) engages the kill switch (section 5) with the reason `reconciliation`, raises an alert, and keeps the broker state for the operator. The service never "fixes" its store silently to match. Until the store and the broker agree again, every intent is rejected `not_reconciled`, the operator reduction of section 5 included (issue #4525). |
| Proof | Spec with a fake broker reporting an extra position: kill switch on, alert metric set. Drill on paper: change the paper ledger behind the service, check the halt and the alert. Alert rule and promtool case in `tests/alerts/alerting.test.yml`. |

### 5. Kill switch, outside the decision component

| Aspect | Rule |
| --- | --- |
| Control | One switch that stops new orders and cancels open orders ([policy](../compliance/risk-limits-policy.md) §4.1). Positions are closed automatically on `drawdown` and `cumulative_loss` (every tick until flat); otherwise closing is a separate, explicit operator action: `POST /v1/risk-execution/admin/reduce` (scope `risk:admin`, amendment issue #2801, owner decision 2026-11-26) builds a sell of at most the position net of open sells (above: `short_selling`), or on a short (ADR-0076 §8) a buy of at most that short, priced at the service's own price; it alone passes the switch and every other check of section 2 applies. It does not pass a reconciliation mismatch or an unreachable broker (`not_reconciled`, section 4, issue #4525): the mismatch is left by aligning the store and the broker; in live, an urgent close would be made at the broker, then aligned by hand. Intents of the decision consumer, sells included, stay rejected. |
| Location | The Risk/Execution service owns its state, in its durable store: a restart keeps it on, and an unreadable state counts as on (fail closed). A missing state (first install or lost volume: the two cannot be told apart) counts as on too (`state_missing`, issue #1933), re-armed by an operator once checked, where an unreadable one cannot be re-armed; the state volume is backed up daily ([BACKUP_DR](../deployment/BACKUP_DR.md)). The decision consumer and the model cannot read or change it. Last resort outside the service: revoke the broker API key, or scale the service to zero. |
| Triggers | Operator (the kill switch routes through the gateway with a `risk:admin` (engage) or `risk:rearm` (re-arm) API key: the key name, set in `x-actor` and read only from the `api-gateway` SVID, is the actor recorded in the audit trail; the owner is the key named `RISK_OWNER_ACTOR`; `GET /admin/status` stays on the pod); automatic: loss limits and drawdown (values in the [policy](../compliance/risk-limits-policy.md)), reconciliation mismatch (section 4), stale data beyond the halt threshold and reject storm (section 7), an audit event dropped by the full outbox (*amendment, issue #3637*). Switching it off is always manual and recorded. |
| Not | Not a feature flag of the gateway or of the model (ADR-0039 flags are read at startup and change behaviour, they do not stop a running order flow), not `FEATURE_RISK_ADJUSTED_FITNESS`. |
| Proof | Specs: every trigger engages it; it survives a restart; an unreadable or missing state rejects intents, a restored backup keeps it on (`tests/k8s/run-kind.sh` restore drill); cancellation still works; under the switch an operator reduction within the position passes, a larger one, a buy and any consumer intent do not. Drill (frequency set by the [policy](../compliance/risk-limits-policy.md)): engage it on paper while orders flow, measure the time to the last order sent, restart the pod, check it stays on. |

### 6. Paper and live separation

| Aspect | Rule |
| --- | --- |
| Control | Same code in both modes. Only the broker adapter differs behind one port: the simulated broker (internal paper ledger, owner choice 2026-11-20) in paper, the real exchange in live. |
| Location | An execution mode read at startup (`paper` by default). `live` is accepted only when the deployment environment is production; the service refuses to start in any other combination: `live` outside production, `live` without live keys, `paper` with live keys present. |
| Keys | Live broker keys exist only in the production Secret (SOPS file), never in compose, staging, CI or `.env.example`. Paper mode uses no broker key. |
| Trace | Every order, event, metric and log line carries the mode. |
| Proof | Specs on the startup check (each forbidden combination refuses to start). No chart values set `DEPLOYMENT_ENV=production` while there is no production target (ADR-0098). |

### 7. Stale market data and abnormal markets

| Case | Rule | Location and trigger | Proof |
| --- | --- | --- | --- |
| Stale data | An intent carries the time it was decided at (*amended by issue #2689, owner 2026-11-26: before, the time of the price, which a daily bar puts hours in the past*); older than a maximum age, it is rejected. The service reads its own reference price, the last closed candle of the instrument from the financial-scraper API (`SCRAPER_API.candlesLatest`, mTLS, no internet egress), at every intent and every tick: it is the only source of the marks, the price age, the sizing checks of section 2 and the paper fills; a failed read, no price or a price older than the halt threshold rejects the intent (`stale_price`). Beyond a longer threshold, new orders halt until fresh data returns (same idea as `TRAINER_MAX_DATA_AGE_MS` in the trainer). | Every intent; periodic check of the feed | Spec with a fake clock; drill: stop the market data feed on paper, check rejections then the halt and the `RiskMarketDataStale` alert |
| Trading halt | Instrument not in trading status at the exchange: reject | Every intent, from the exchange instrument status | Spec with a halted symbol |
| Gap | Reference price moved more than the band since the decision: reject (the price band of section 2) | Every intent | Spec |
| Reject storm | N broker rejections or errors within a window: kill switch with the reason `rejects` | Every broker answer | Spec |
| Broker unreachable | No resend, orders in flight go to `unknown`, reconciliation on recovery before any new intent | Every submission | Spec; drill: cut egress to the broker on paper |

### 8. Where the context sits: options

| Option | What it is | Advantages | Drawbacks |
| --- | --- | --- | --- |
| **A. Dedicated service** (recommended) | `risk-execution` as above, separate from the decision consumer | Limits hold whatever the model or the consumer does; one holder of broker keys; its own identity, ACL, alerts and rollout | One more deployable, one more hop of latency (irrelevant at this trading frequency) |
| B. Module of the decision consumer | Risk and broker code inside the ADR-0049 consumer | Fewer moving parts | A consumer bug or compromise lifts the limits; broker keys share a process with model code; the kill switch is in the component it must stop |
| C. api-gateway middleware | Former §6 suggestion | None for this purpose | The order path is service to service and never crosses the gateway; mixes public ingress and trading |
| D. Exchange-side limits only | Rely on the broker's own limits | No code | Not configurable per strategy, no reconciliation, no kill switch we control; useful as an extra layer only |

**Recommendation: A.** The independence from the model is the point of the layer; B to D give it up.

### 9. Milestones and what each one requires

Order of milestones: ADR-0049 option B (offline inference, no order) → paper trading for at least 30 days → live. No milestone is skipped.

| Requirement | Before paper | Before live |
| --- | --- | --- |
| Section 1: separate service, identity, ACL | Required | Required |
| Section 2: every pre-trade check | Required | Required, global exposure cap from the [policy](../compliance/risk-limits-policy.md), other caps set by the project owner in the service configuration |
| Section 3: lifecycle, idempotency, `unknown` handling | Required | Required, crash drill passed |
| Section 4: reconciliation | Required, against the paper ledger | Required, against the real account |
| Section 5: kill switch | Required, drill passed | Required, drill passed in the last period set by the [policy](../compliance/risk-limits-policy.md) |
| Section 6: paper/live lock | Required | Required, live keys in production only |
| Section 7: stale data and abnormal markets | Required | Required, drills passed |
| [Loss limits and kill switch policy](../compliance/risk-limits-policy.md) | Values set | Values set and reviewed |
| ADR-0030 walk-forward criteria met | — | Required, paper trading ≥ 30 days included |
| `algorithmic-trading-compliance.md` §6 prerequisites (Binance terms, annual review…) | — | Required |
| This ADR Accepted with a `**Verified by:**` line | — | Required |
| Exchange-side guards of the real adapter, as the exchange allows: cancel-on-disconnect or API dead man's switch (a resting order must not outlive the pod), API key without withdrawal right and bound to the egress IP, account limits set at the exchange | — | Required |

**Deployed everywhere before it has a caller** (decision of the project owner, 2026-11-23, issue #1995). `risk-execution` stays in every overlay, production included. The "Before paper" column requires the kill switch, reconciliation and stale-data drills on the deployed service, with its state backup and alerts; removing it from production would leave them unproven where paper trading will run. The cost (one pod, one PVC, its alerts and backup) is accepted.

### 10. Rollout pause accepted while one pod owns the state

Decision of the project owner, 2026-11-26, issue #2879. `risk-execution` keeps the kill switch, the orders and the paper ledger on one ReadWriteOnce volume, so it runs one pod with `strategy: Recreate`: the old pod stops before the new one starts, and two writers of this state never exist. Each rollout therefore leaves the service without a ready pod for its stop (grace period) and its start up to the first reconciliation, about 45 s on the CI kind cluster with the images already pulled (run 45631152232, issue #2866 removed the pull from the pause). During the pause the decision consumer skips its passes (`decision_skipped_total{reason="error"}`) and the next pass after the pause resumes; the admin routes do not answer.

- **Accepted** as an exception to the "no interruption during a release" objective: a single writer of financial state ranks above availability during a release, and a model with a standby pod adds a writer lease, shared storage and fencing of the old writer, i.e. new failure modes on the most sensitive state.
- **No timing gate.** The duration is an order of magnitude, not a threshold: a check timed on the resource-limited CI kind cluster would fail on noise and block unrelated releases. The CI log of the pause stays informational.
- **Static guard.** The chart values give `risk-execution` `singleton: true` (one replica, no HPA) and `strategy: Recreate`: a fix that removes the pause by a rolling update would run two writers of the volume.
- **Reopening condition.** Before the "live" milestone of section 9, or before the decision consumer needs orders during a rollout, a new ADR must move this state out of the pod volume (database), add a writer lease and fence the old writer, then remove the pause. Until then, an audit must not report this pause as an anomaly.

## Consequences

- `algorithmic-trading-compliance.md` §6 and `bounded-contexts.md` point here instead of suggesting controls in the api-gateway.
- A decision consumer added before this layer must not hold broker credentials or send orders: an executing consumer without it would expose 100 % of the allocated capital.
