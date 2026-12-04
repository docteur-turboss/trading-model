# Model Evaluator

**Package:** `model-evaluator`
**Path:** `services/model-evaluator/`

## Role

Offline consumer of trained models (ADR-0049, option B). No order flow, no market exposure. On each `training.model.published` it reads the manifest then the weights from the trainer artifact volume, checks them, and records one evaluation per `(symbol, version)`. It copies the `admissible` verdict of the manifest (ADR-0069) and never promotes a model.

## Flow

1. The bus delivers `training.model.published` to the in-process consumer of the service (at-least-once).
2. A record already stored for `(symbol, version)`: answer `duplicate`, nothing is read.
3. Reads the manifest, then the weights, from the trader-trainer artifact volume (`TRAINER_MODEL_DIR`, [ADR-0089](../adr/0089-model-readers-mount-the-artifact-volume-read-only.md)). A version absent from the volume fails the delivery.
4. The sha256 of the weights must equal the manifest and the event, and the length must match the manifest. Otherwise the delivery fails (retries, then the dead stream) and nothing is recorded.
5. Replay (ADR-0079): reads the candles (one-minute or daily bars) of the manifest window, `from` to `to` and never later, from financial-scraper, and plays the model greedily (epsilon 0) with `@trading-model/model-runtime/replay` over the test steps. A `sector` or `allocator` model is replayed over its components: their manifests, weights and candles are read and checked first (ADR-0076). The record gets `replay: "done"` with `metrics` (`policy: "greedy"`, Sharpe, Sortino, Calmar, buy and hold Sharpe of the test segment), or `replay: "failed"` with a `reason`: `no-window`, `missing-candles`, `signals-unsupported` (a model with signal inputs, which the candles do not carry), `unsupported-interval: ...`, `no-components` (sector, allocator), `replay-error: ...`. A candle read error records nothing: the delivery fails and the bus retries it.
6. The record is created exclusively (`wx`) in `EVALUATIONS_DIR/<symbol>/<version>.json`: a redelivery never overwrites it.

## Dependencies

| Dependency | Type |
| --- | --- |
| Redis (bus journal) | Consumption of `training.model.published` |
| PVC `trainer-checkpoints-pvc` (read-only) | Manifest and weights |
| financial-scraper | Candles of the replay window (candles of a symbol, `/v2/candles/symbols/<symbol>`; daily bars are rebuilt from its signals) |
| PVC `model-evaluations-pvc` | Evaluation records (one replica, `Recreate`) |

## Configuration

`EVALUATIONS_DIR`, `TRAINER_MODEL_DIR` (trader-trainer artifact volume, default `/data/checkpoints/models`, mounted read-only, [ADR-0089](../adr/0089-model-readers-mount-the-artifact-volume-read-only.md)): see [ENV.md](../deployment/ENV.md), plus the common variables.

## Events

Routes: [event-routes.ts](../../packages/contracts/src/event-routes.ts).

| Direction | Topic | Peer | When |
| --- | --- | --- | --- |
| In | `training.model.published` | from trader-trainer | each stored model |
| Out | `dlq.entry.added` | audit-logger | published by the bus library, not by service code, when a delivery goes to the dead stream |

## Metrics

| Metric | Content | Alert and runbook |
| --- | --- | --- |
| `model_evaluations_total{outcome="recorded\|duplicate"}` | published models handled | no alert of its own, [runbook](../operations/runbooks/runbook-trainer.md#model-evaluator) |
| `model_replay_sharpe_gap{symbol}` | replayed minus published (`admission.criteria.sharpe`) test Sharpe, newest replayed model | no alert, [dashboard](../../deploy/k8s/infra/dashboards/bus-databases.json) |
| `mm_messages_delivered_total{topic,status}`, `mm_messages_dlq_total{topic,reason}` | bus deliveries and dead letters | [`MessageDeliveryLowSuccessRate`](../operations/runbooks/runbook-message-bus-outage.md) |
| `mm_handler_duration_seconds{topic,service}`, `mm_publish_failures_total{topic}` | handler durations and publications refused by the journal | no alert |
| `mm_journal_pending_entries{topic,service}`, `mm_journal_oldest_pending_age_seconds{topic,service}` | backlog of the subscription | [`JournalBacklogOld`](../operations/runbooks/runbook-message-bus-outage.md#3-backlog-of-a-subscriber) |
| `bus_dead_letters{topic}` | entries waiting in the dead stream | [`BusDeadLetters`](../operations/runbooks/runbook-message-bus-outage.md#4-dead-letters-stuck-refused-or-lost) |
| `mm_journal_trimmed_pending_total{topic,service}` | events lost without a dead letter: trimmed before delivery | [`JournalEntriesTrimmed`](../operations/runbooks/runbook-message-bus-outage.md#5-journal-entries-trimmed-before-delivery) |
| `bus_publisher_rejected_total{topic,publisher}`, `mm_journal_unreadable_total{topic,service}` | events dropped without a dead letter: publisher not allowed, entry not JSON | [`BusPublisherRejected`, `BusJournalUnreadable`](../operations/runbooks/runbook-message-bus-outage.md#7-entries-dropped-unreadable-or-publisher-rejected) |
