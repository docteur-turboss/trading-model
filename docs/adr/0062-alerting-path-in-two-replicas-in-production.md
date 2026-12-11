# ADR-0062: Alerting Path in Two Replicas in Production

**Status:** Accepted
**Date:** 2026-11
**Related:** [ADR-0024](./0024-pod-spread-across-nodes.md) (spread across nodes), [ADR-0056](./0056-infrastructure-metrics-exporters.md) (infrastructure metrics)
**Verified by:** `deploy/k8s/overlays/production/monitoring-values.yaml` (2 replicas, PodDisruptionBudget and hard anti-affinity for Prometheus and Alertmanager; staging stays at 1), `scripts/observability-gate.mjs`

## Context

With one pod each of Prometheus and Alertmanager, a drain or release left no rule evaluation or notification (issue #809).

## Decision

1. **Production only.** The `production` values of the kube-prometheus-stack chart run Prometheus ×2 and Alertmanager ×2, each with a PodDisruptionBudget (`minAvailable: 1`) and a hard pod anti-affinity on `kubernetes.io/hostname`. Staging and staging-local stay at 1 replica.
2. **Alertmanager cluster.** The Prometheus Operator makes the pods peers (gossip on port 9094, TCP and UDP, NetworkPolicy). Silences and notification log are replicated by the cluster, so a notification is sent once.
3. **Prometheus.** Both replicas have the same config and evaluate the same rules. The operator sends every alert to every Alertmanager pod (endpoints of the Alertmanager Service) and drops the replica external label before sending, so both copies of an alert are one alert: `Watchdog` reaches the dead man's switch once per route interval and `up`/`absent` alerts are not doubled.
4. **Staying at one replica**, by decision: Grafana, Loki, Jaeger (loss of consultation, not of detection; Loki and Jaeger hold local state), blackbox-exporter and kube-state-metrics (stateless but a restart loses at most one scrape; the `for:` of their alerts covers it).

## Alternatives Considered

| Alternative | Reason for Rejection |
| --- | --- |
| One replica and the dead man's switch only | Says nothing about the business during a drain |
| Thanos / Mimir | Too heavy for the project |
| Alertmanager behind the Service only | The Service picks one pod: the other never sees the alerts |

## Consequences

Prometheus storage and CPU double in production (two 50Gi PVCs). Dashboards read one replica through the Service `prometheus`. The CI renders production but never runs it: a ready cluster with 2 peers and one notification per test alert are checked by hand (`api/v2/status`), not by a job. Gossip is not authenticated: the NetworkPolicy limits port 9094 to the namespace.
