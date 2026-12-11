# ADR-0044: trader-trainer Runs as a Singleton

**Status:** Accepted
**Date:** 2026-11
**Related:** [ADR-0058](./0058-trainer-handover-through-a-lease.md) (amends it: decision 1 superseded, the trainer rolls out through a Lease handover), ADR-0042 (deleted) (same pattern for the collector), [ADR-0024](./0024-pod-spread-across-nodes.md) (its trader-trainer row no longer applies), [ADR-0022](./0022-versioned-model-artifacts.md)
**Verified by:** `deploy/helm/trading-model/values.yaml` (`services.trader-trainer`), `tests/k8s/run-kind.sh`

## Context

The training state, data buffer and loop live in the pod's memory. Under an HPA of 1 to 3 pods, models diverged, CPU cost grew and the read routes answered according to the pod hit (issue #501).

## Decision

1. *(Superseded by ADR-0058: `RollingUpdate` with a Lease, only its holder trains.)* `trader-trainer` runs exactly one pod: `replicas: 1`, no HorizontalPodAutoscaler, strategy `Recreate`, so a rollout never runs the old and the new trainer side by side.
2. Sizing stays vertical: the VPA `trader-trainer-vpa` (`updateMode: "Off"`) keeps recommending requests; raising them is a manifest change.
3. Several trainers need a new ADR first: partition by symbol (StatefulSet ordinal or a lease per symbol) and read the training state from a shared store.

## Consequences

- No horizontal scaling: one trainer's CPU bounds training throughput.
- Each release and each pod loss stops training and empties the read routes until the new pod is ready (releases no longer since ADR-0058; a pod loss still does); the training state starts over, but at startup the trainer rehydrates each symbol's best-agent summary from its newest model manifest (issue #533), so the read routes answer with the last published agent (`model` carries its version) until a new training replaces it. The candle window is read from the stored candles (`GET /candles/symbols/:symbol` of financial-scraper, newest `TRAINER_DATA_WINDOW` one-minute candles closed by the start of each session, issue #1209): a new pod trains on the same window as an old one; the bus candle topic is only a notification. The other market data (trades, books, tickers, prices) is no longer a feature source (ADR-0078). Published model artifacts stay on the checkpoint volume.
- The read routes answer the same state whatever the call.

## Alternatives Considered

| Alternative | Reason for Rejection |
| --- | --- |
| Partition symbols across pods (StatefulSet or lease) plus a shared state store | Changes the read API and the training loop; not needed at two symbols |
| Keep the HPA, pin `minReplicas`/`maxReplicas` to 1 | Leaves a scaling object that one edit turns back on; nothing to guard against |
| `RollingUpdate` with `maxSurge: 1` | Runs two trainers during each rollout |
