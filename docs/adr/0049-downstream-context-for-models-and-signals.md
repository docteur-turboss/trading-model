# ADR-0049: Downstream Context and Contract for Trained Models and Collected Signals

**Status:** Accepted
**Date:** 2026-11
**Verified by:** `services/model-evaluator/tests/unit/evaluate-model.spec.ts` (one record per symbol and version, no duplicate on redelivery, sha256 refusal), `services/trader-trainer/tests/unit/adapters/inbound/http/model-routes.spec.ts` (weights 200 to a listed caller, 403 to any other), `packages/runtime-http/tests/unit/adapters/inbound/acl-config.spec.ts`, `scripts/api-contract.mjs` (`bun run api:check`), `services/decision-consumer/tests/unit/decide.spec.ts` and `tests/contract/decision-consumer-routes.spec.ts` (option C, ADR-0087)
**Related:** [ADR-0022](./0022-versioned-model-artifacts.md) (versioned artifacts, closed weights route), [ADR-0030](./0030-mt4-point-in-time-features-and-success-criteria.md) (walk-forward criteria), [ADR-0036](./0036-multi-dimension-signals-mvp.md) (signals), ADR-0019 (deleted) (bus), [ADR-0039](./0039-configuration-feature-flags.md) (feature flags), [ADR-0011](./0011-spiffe-spire-workload-identity.md) (identities), [ADR-0064](./0064-risk-and-execution-context-before-order-flow.md) (risk and execution layer required before any order)

**Option C (issue #2318, 2026-11-23):** implemented by [ADR-0087](./0087-paper-decision-consumer.md).

**Transport superseded:** the weights route and `MODEL_DOWNLOAD_CALLERS` named below are gone; readers mount the artifact volume ([ADR-0089](./0089-model-readers-mount-the-artifact-volume-read-only.md)).

**Decision (owner, issue #1133, 2026-11-14):** option **B** (offline inference) now; paper trading (option C) in a later issue, once the Risk/Execution context of ADR-0064 exists; real capital is out of scope for now; signal collection is kept (section 3, reason recorded there). Issue #1141 delivers B in two steps (owner choice, 2026-11-14): the plumbing of the contract first (service `model-evaluator`, SPIFFE identity, ACL, `MODEL_DOWNLOAD_CALLERS`, subscription, manifest then weights read, sha256 and manifest verification, one record per `(symbol, version)` on a PVC, the manifest `admission` verdict copied, never a promotion), then the replay on stored candles and signals with the ADR-0030 metrics in a separate issue, on a package shared with the trainer.

## Context

The two business outputs of the platform have no consumer (checked on `00b5bc78`):

- **Trained models.** The trainer writes an immutable artifact per symbol (ADR-0022) and publishes `training.model.published` (`packages/contracts/src/training-events.ts`). The only subscriber is audit-logger, which subscribes to the training topics. The weights route `GET /models/:symbol/:version/weights` is service-to-service only and answers 403 to every caller while `MODEL_DOWNLOAD_CALLERS` is empty: it is empty in `deploy/k8s/config/trader-trainer.properties` (line 41) and in `docker-compose.yml` (line 379, default `${MODEL_DOWNLOAD_CALLERS:-}`).
- **Signals.** financial-scraper collects the sources of `signal-registry.json` (ADR-0036) and serves them at `GET /financial-scraper/signals/assets/:assetId`. trader-trainer does not read them: a case-insensitive search for `signal` in `services/trader-trainer/src` finds one comment (`application/server.ts:34`, readiness). ADR-0036 records that no Analyst or Sector Manager exists.

No Strategy, Execution or Evaluation context exists. The value produced stops at the artifact file, and the architecture cannot be checked on the flow that matters: the trading decision. `SIGNAL_COLLECTION_ENABLED=true` in `deploy/k8s/config/financial-scraper.properties` (line 38). `git log -- services/financial-scraper/src/config/signal-registry.json` shows a single commit (`2059e861`, PR #383): no source was added then removed.

## Decision

### 1. Contract of any downstream context

Whatever option is chosen, the downstream context depends on the existing, versioned surface and nothing else:

1. **Trigger:** subscribe to `training.model.published` through message-manager (ADR-0019, superseded by ADR-0073). The event is a notification; the consumer treats a delivery as at-least-once and idempotent on `(symbol, version)`, both carried by the event with the weights `sha256` (published only once the artifact is stored; the deduplication id derives from `(symbol, version)`).
2. **Read:** `GET /models/:symbol/:version` (manifest, public) then `GET /models/:symbol/:version/weights` (service-to-service). The consumer verifies the weights against `x-model-sha256` and the manifest. The manifest carries the topology, the feature layout and the normalization statistics: the consumer rebuilds the agent from it and never from trainer code (ADR-0022).
3. **Caller identity:** the consumer gets its own SPIFFE identity (ADR-0011), an ACL entry on trader-trainer, and its service name added to `MODEL_DOWNLOAD_CALLERS` in `deploy/k8s/config/trader-trainer.properties` and in the compose environment. These changes ship with the consumer, not before.
4. **Admission:** a model is used for decision only if it meets the ADR-0030 walk-forward criteria. The trainer checks those a single test segment allows and writes the verdict in the manifest (`admission`) and the event (`admissible`) ([ADR-0069](./0069-model-admission-verdict-on-the-test-segment.md)); `admissible` makes a model eligible, never promotes it: its first use for decision is a manual promotion. Per-model admission is not enough for real capital: the MT4 walk-forward must also pass at system level, paper trading included, a blocking prerequisite of [algorithmic-trading-compliance.md](../compliance/algorithmic-trading-compliance.md) §6 (items 11-12).
5. **Signals** are read through the existing serving route; a consumer weighs `confidenceScore` and the age (`now - observedAt`) as features (ADR-0036, decision 3).

### 2. Options for the downstream context

| Option | What it is | Advantages | Drawbacks | Cost |
| --- | --- | --- | --- | --- |
| A. Nothing for now | Keep the state, document it | No cost, no new surface | The trading decision stays unvalidated; artifacts accumulate unused | None |
| B. Offline inference | A batch evaluation job (CLI or CronJob, no order flow) reads each new artifact, replays it on stored candles and signals, and records metrics | Smallest step that exercises the contract end to end; checks ADR-0030 criteria on every model; no market risk | Not a live decision; still a new deployable | One small service or job, one SPIFFE entry, one ACL entry |
| C. Paper trading | A service consumes the event, runs the model on live market data and keeps a simulated wallet | Validates the real decision flow and latency | Largest scope: market feed, state, wallet, alerts, runbooks | A full service (Strategy + simulated Execution + Evaluation) |

**Chosen: B**, shaped as the contract of section 1 so that C can reuse it. B proves the event, the artifact read, the identity and the ACL with no market exposure. Live execution is out of scope: any order flow, paper or live, first needs the separate Risk/Execution context of [ADR-0064](./0064-risk-and-execution-context-before-order-flow.md), and option C cannot send an order without it.

### 3. Collected signals while nobody consumes them

| Option | Effect |
| --- | --- |
| Freeze: `SIGNAL_COLLECTION_ENABLED=false` | Stops the load on public APIs (SEC EDGAR, ECB, NWS, Wikimedia) and the MySQL growth. History is lost for good: for ECB, NWS and Wikimedia, `observedAt` is the first collection that saw a value (ADR-0036, decision 3), so a gap cannot be backfilled point-in-time. |
| Keep, with the reason recorded | History accumulates for the future consumer; the cost is small (requests rate-limited per source). |

**Chosen: keep collecting**, because a future consumer needs point-in-time history that cannot be rebuilt (ADR-0030), the sources are free for any use (ADR-0036, decision 2), and the load is bounded by `maxRequestsPerMinute`. Revisit if MySQL growth or a source's terms change. Freezing is one flag away (ADR-0039) and needs the owner's decision: this ADR changes no manifest.

## Consequences

- `model-evaluator` is the consumer of option B: its identity, ACL entry and `MODEL_DOWNLOAD_CALLERS` value ship with it. Models have an offline consumer. Signals have a reader since issue #1297: trader-trainer reads and measures the point-in-time window of the assets named by `TRAINER_SYMBOL_ASSETS` at each session (`tt_signal_window_size`), without feeding the model; they reach the network as inputs only behind `FEATURE_SIGNAL_INPUTS` (ADR-0081).
- The replay of models on stored candles (ADR-0030 metrics) is delivered by ADR-0079: the records carry `replay: "done" | "failed"`.
- The trainer is not changed to read signals: that is a separate decision once a consumer defines which signals matter.
