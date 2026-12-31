# decision-consumer

Paper decision loop ([ADR-0087](../adr/0087-paper-decision-consumer.md)): plays the promoted models on the last closed bar and sends the resulting order to `risk-execution`. No broker key; never touches the kill switch or the mode.

## Loop

Every `DECISION_TICK_MS` (default 10 s), for each model of `PROMOTED_MODELS` (`symbol@version,…`, empty by default: nothing decides):

1. Load once: manifest, then weights, from the trader-trainer artifact volume (`TRAINER_MODEL_DIR`, mounted read-only, [ADR-0089](../adr/0089-model-readers-mount-the-artifact-volume-read-only.md)), sha256 checked against the manifest. Skipped unless `admission.admissible` is true and the replay interval is 1 minute or 1 day.
2. Audit once: publish `DecisionEvent.PromotionLoaded` (`decision.promotion.loaded`: symbol, version, sha256) on the bus (Redis journal, ADR-0073). A refused publication (also no subscriber, `requireSubscriber`) means no decision (fail closed): `decision_skipped_total{reason="error"}`, retried at the next pass.
3. Decide once per closed bar: read the decided bar alone first (not there: `reason="missing-bar"`, nothing else read), then read the candles before the decided bar (`DECISION_WINDOW_BARS`, at least `MARKET_LOOKBACK_BARS` for a 1-minute model, or hierarchy analyst, with market groups, whose books and trades are read over the same window), plus that bar (N+1 candles), from financial-scraper, run `decideOnLastBar` of [model-runtime](./model-runtime.md). Fewer than 50 bars after the last gap of the window (a gap is more than one missing bar, issue #4509: one missing or dropped bar does not cut the window): no decision (`reason="gap"`, or `"inconsistent-bar"` when a candle of the window has `low`/`high` not bounding `open`/`close`). A model trained on signals ([ADR-0081](../adr/0081-signal-inputs-to-the-network.md) §5; each signalled analyst of a hierarchy alike) also reads `GET` `/v2/signals/assets/:assetId` of financial-scraper (`features.signals.assetId`) over the 30 days to the bar's close: older bars of the window see unknown signals, as in training. A failed read decides nothing on the bar (`reason="signals-unavailable"`, retried at the next pass); a manifest whose signal fields or normalization are incomplete is refused at load (`reason="signals-incomplete"`, detail in the log).
4. Size the order: open orders count as filled in the gap; a sale is bounded by the real position net of open sells (`GET` `/positions/:symbol` of risk-execution), a buy by what is left of the model's exposure cap, divided by `price × worstPriceFactor`. No room, or an order under the minimum size ([ADR-0087](../adr/0087-paper-decision-consumer.md) §3): counted as `hold` (`no-room` or `below-min-gap`), nothing sent.
5. `POST` to the `/intents` route of risk-execution. Decision id `symbol:<bar open ms>` (`:<rank>` appended for the later slices of a gap): the same bar gives the same id whatever the model version, so a restart or a second pod of a rollout is deduplicated.

A failure of one model is logged and counted (`decision_skipped_total{reason}`); it never stops the others. The counter counts every pass; the log line only when the version or the reason changes, or after a decision.

## HTTP

`GET /v1/engine` (gateway `/v1/decision-consumer/engine`, scope `read`): sectors, analysts (with `judged`, the advices whose horizon is over, and `reliability`, the share right of the last 100, absent under 20), shares, views, last decision and its time, all from the last `decision.allocation.decided` kept in memory. `?level=sectors`: sector shares only; `?sector=<symbol>`: that sector and its analysts. No allocator promoted, or none decided yet: 200 with `decided: false` and the `reason`.

## Events

| Direction | Topic | Peer | When |
| --- | --- | --- | --- |
| In | none | | not in `EVENT_SUBSCRIBERS` ([event-routes.ts](../../packages/contracts/src/event-routes.ts)) |
| Out | `decision.promotion.loaded` | audit-logger | once per promoted model and process, before its first decision |
| Out | `decision.allocation.decided` | audit-logger | after each bar the allocator decides, order or not: sector shares on the previous bar and this one, asset shares (`reason` when no order went out), cash, and each analyst's view and confidence (the share its signal gives that view). Not awaited (a bus down delays no decision, a failure is logged); messageId `<symbol>@<version>:<bar>`, so a bar decided again is chained once |

## Metrics

| Metric | Content | Alert and runbook |
| --- | --- | --- |
| `decision_intents_total{outcome,reason}` | `hold`, or the risk-execution status and its reason | [`DecisionIntentsRejected`](../operations/runbooks/runbook-risk-execution.md#decisionintentsrejected) |
| `decision_skipped_total{reason}` | passes that decided nothing | [`DecisionPassFailing`](../operations/runbooks/runbook-risk-execution.md#decisionpassfailing) (`reason="error"`), [`DecisionModelRefused` / `DecisionModelSkipping`](../operations/runbooks/runbook-risk-execution.md#decisionmodelskipping) (other reasons but `covered-by-hierarchy`) |
| `decision_pass_duration_seconds` | duration of one pass | none |
| `decision_bar_to_send_seconds` | delay from the close of the decided bar to the sending of its intent | no alert, [dashboard](../../deploy/k8s/infra/dashboards/bus-databases.json) |

## Configuration

`PROMOTED_MODELS`, `DECISION_TICK_MS`, `DECISION_WINDOW_BARS`, `TRAINER_MODEL_DIR`: see [ENV.md](../deployment/ENV.md). Callers allowed on risk-execution: `decision-consumer` and the operator only (403 otherwise).
