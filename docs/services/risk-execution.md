# Risk Execution

**Package:** `risk-execution`
**Path:** `services/risk-execution/`
**Port:** 8454 (`RISK_EXECUTION_PORT`), container `trading-risk-execution`

## Role

Owns every order and the kill switch ([ADR-0064](../adr/0064-risk-and-execution-context-before-order-flow.md)). Paper only: simulated broker, no live adapter. Limits and re-arm rules: [risk-limits-policy](../compliance/risk-limits-policy.md).

## Routes

Schemas: `RISK_API` in `src/adapters/inbound/api-routes.ts` (ADR-0021).

- **Public, through the gateway** ([ADR-0059](../adr/0059-scoped-api-keys-and-dlq-actor.md)): POST `/v1/risk-execution/admin/kill-switch` (engage, scope `risk:admin`), `/v1/risk-execution/admin/kill-switch/rearm` (re-arm, scope `risk:rearm`), `/v1/risk-execution/admin/reduce` (sell down a position while the kill switch is on, scope `risk:admin`); GET `/v1/risk-execution/risk-state` (mode, limits as in `risk.limits.loaded`, value reached, kill switch with reasons, open orders; scope `read`, no action), `/v1/risk-execution/portfolio` (cash, valued positions paged by `after`/`limit` with their `sector` (null: no `binance` alias in the registry, or sectors unknown), equity, daily P&L, `stale` flags, `sectors.status` `fresh` / `copy` of `sectors.at` (scraper unreachable, last read kept in `sectors.json`) / `unknown`; scope `read`, gateway and the service's own identity), `/v1/risk-execution/portfolio/history?from&to` (daily statement from `portfolio-daily.json`: one row per UTC day with equity, cash, invested, gain, loss, worst drawdown, fees, exposure (invested over equity), orders filled and refused, plus `totals` of the period (fees and orders summed, mean exposure); a day not recorded is absent; `unreadable: true` when the file cannot be read, then nothing is written to it). The API key name, sent by the gateway in `x-actor`, is the actor recorded in the audit trail; any other caller gets 403.
- **Internal**: `/intents` and `/positions/{symbol}` for decision-consumer only; `/orders/{clientOrderId}/cancel` for the service's own identity only; `GET /admin/status` for the service's own identity (`scripts/risk-admin.sh status`, from the pod).

## Events and metrics

Bus events: `risk.order.transitioned`, `risk.kill-switch.engaged`, `risk.kill-switch.rearmed`, `risk.kill-switch.rearm-refused`, `risk.limits.loaded` (audit trail, ADR-0064 §3). Metrics `risk_*`: `services/risk-execution/src/config/metrics.ts`, dashboard `deploy/k8s/infra/dashboards/risk-execution.json`. `risk_intent_duration_seconds` is not on that dashboard. Audit events wait in the outbox `risk-event-outbox.json` (refused re-arms and loaded limits: `risk-notice-outbox.json`) until published (`risk_outbox_pending`); a dropped one (`risk_outbox_dropped_total`) engages the global kill switch ([runbook](../operations/runbooks/runbook-risk-execution.md)).

## State

Durable files in `RISK_STATE_DIR` (`/data/risk-execution`): `state.json` (kill switch, orders) and `paper-ledger.json`. Compose volume `risk-execution-data`; ReadWriteOncePod PVC in K8s. A `.lock` file (`host:pid:starttime`, mtime refreshed every 10 s as a 30 s lease) refuses a second live process, also from another pod; a lock of a dead process, of the previous format `host:pid`, of a PID reused by another process (other start time: container restart), an expired lease or an unreadable content is taken over. An unreadable state engages the global kill switch. A state write not done after `submitTimeoutMs` (5 s) makes `status` report `ready: false`: no more writes or orders until that write settles.

## Configuration

`EXECUTION_MODE`, `RISK_*`: see [ENV.md](../deployment/ENV.md).

## Operations

[runbook-risk-execution](../operations/runbooks/runbook-risk-execution.md).
