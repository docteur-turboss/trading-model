# ADR-0044: trader-trainer and financial-scraper Run as Singletons

**Status:** Accepted
**Date:** 2026-11
**Related:** [ADR-0024](./0024-pod-spread-across-nodes.md) (its trader-trainer row no longer applies), [ADR-0022](./0022-versioned-model-artifacts.md)
**Verified by:** `deploy/helm/trading-model/values.yaml` (`services.trader-trainer`, `services.financial-scraper`), `tests/k8s/run-kind.sh`

## Context

The training state, data buffer and loop live in the pod's memory. Under an HPA of 1 to 3 pods, models diverged, CPU cost grew and the read routes answered according to the pod hit (issue #501). The scrape and signal crons of financial-scraper must also run in one place, or each symbol is scraped twice. A one-minute pause per rollout is acceptable on a one-node staging with no production (ADR-0085).

## Decision

1. `trader-trainer` and `financial-scraper` each run exactly one pod: `singleton`, no HorizontalPodAutoscaler, strategy `Recreate`, so a rollout never runs the old and the new pod side by side. The scraper pod serves the API and runs the crons. On SIGTERM the trainer ends its session after the current generation, then stores and publishes its model. The two pods restart in the same rollout: a training cycle that cannot read the stored candles runs again 60 s later, not at the next interval.
2. The ban deadlines of the scraper's sources (Binance, signal sources) are kept in the MySQL table `source_quarantine` (migration 019) and read back before the first cycle, so a restart never calls a banned source.
3. Sizing stays vertical: the VPA `trader-trainer-vpa` (`updateMode: "Off"`) keeps recommending requests; raising them is a manifest change.
4. Several trainers or collectors need a new ADR first: partition by symbol (StatefulSet ordinal or a lease per symbol) and read the training state from a shared store.

## Consequences

- No horizontal scaling: one trainer's CPU bounds training throughput.
- Each release and each pod loss stops training and collection and empties the read routes of both services until the new pod is ready (about a minute; candles are backfilled from the last stored one, order books of the gap are lost); the training state starts over, but at startup the trainer rehydrates each symbol's best-agent summary from its newest model manifest (issue #533), so the read routes answer with the last published agent (`model` carries its version) until a new training replaces it. The candle window is read from the stored candles (`GET /candles/symbols/:symbol` of financial-scraper, newest `TRAINER_DATA_WINDOW` one-minute candles closed by the start of each session, issue #1209): a new pod trains on the same window as an old one; no `market.*` topic exists. With the market input flags the trainer also reads order books and trade bars through the scraper (ADR-0099), and `decision-consumer` and `risk-execution` read candles from it too (ADR-0087), so a scraper outage reaches all three. Published model artifacts stay on the checkpoint volume.
- The read routes answer the same state whatever the call.

## Alternatives Considered

| Alternative | Reason for Rejection |
| --- | --- |
| Partition symbols across pods (StatefulSet or lease) plus a shared state store | Changes the read API and the training loop; not needed at the few symbols and assets of `TRAINER_SYMBOL_ASSETS` / `TRAINER_ASSETS` |
| Keep the HPA, pin `minReplicas`/`maxReplicas` to 1 | Leaves a scaling object that one edit turns back on; nothing to guard against |
| `RollingUpdate` with `maxSurge: 1` | Runs two trainers or two collectors during each rollout |
| `RollingUpdate` and a Kubernetes Lease held by the working pod | Election code, RBAC, an API server NetworkPolicy and alerts to avoid a one-minute pause nobody needs |
