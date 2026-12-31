# Alerting

```
services /metrics ─┐
backup exporter ───┼─► Prometheus ── rules (deploy/k8s/infra/config/alerting.yml) ──► Alertmanager ──► Slack #alerts / #alerts-warning
Alertmanager ──────┤                                                                     ├─► Pushover (critical)
Prometheus itself ─┘                                                                     └─► dead man's switch (Watchdog, every minute)
```

```bash
NS=trading-model-staging
```

## Configuration

| What | Where |
| --- | --- |
| Rules | `deploy/k8s/infra/config/alerting.yml`, mounted by compose and the source of the K8s ConfigMap `prometheus-rules` |
| Routing | `deploy/k8s/infra/config/alertmanager.yml`, mounted by compose and the source of the K8s Secret `alertmanager-config` |
| Credentials, K8s | Secret `alertmanager-credentials` (keys `SLACK_WEBHOOK_URL`, `PUSHOVER_USER_KEY`, `PUSHOVER_TOKEN`, `DEADMAN_URL`), written by `deploy.yml` from the GitHub environment secrets `ALERTMANAGER_SLACK_WEBHOOK_URL`, `ALERTMANAGER_PUSHOVER_USER_KEY`, `ALERTMANAGER_PUSHOVER_TOKEN`, `ALERTMANAGER_DEADMAN_URL` |
| Credentials, compose | one file per key in `ALERTMANAGER_CREDENTIALS_DIR` (default `observability/alertmanager-credentials/`, git-ignored) |

A changed Secret needs no restart. A deploy fails at its first step while one
of the four is missing.

### Dead man's switch

`Watchdog` always fires. Alertmanager sends it every minute to `DEADMAN_URL`, a
heartbeat check of an external service (healthchecks.io...). Configure that
check to notify someone directly (email, SMS), not through this Alertmanager.

### Warnings

`#alerts-warning` gets one message when a warning starts, one when it ends, and
one digest each morning (08:00 to 09:00, Europe/Paris) of those still active,
with their start. No repeat, no digest when none is active. Criticals repeat as before.

## Alerts on the alerting path

- `AlertmanagerNotificationsFailing`: a receiver rejects notifications. Check the webhook and keys in the credentials above
- `PrometheusRuleEvaluationFailures`: a rule cannot be evaluated. See the Prometheus UI, Status > Rule health

Configure the heartbeat service with a 1 min period and a grace period of at least 10 min, or one failed send pages as a false positive.

## Loki and the trace pipeline

Log and trace retention: [Data Retention Policy](../compliance/data-retention-policy.md).
Observability data is not backed up.

- `LokiPushFailing`: `kubectl -n "$NS" logs sts/loki`; `kubectl -n "$NS" exec sts/loki -- df -h /loki` (full PVC: check `LokiRetentionStale`)
- `LokiRetentionStale`: `kubectl -n "$NS" logs sts/loki`, look for compactor errors; the PVC drains at the next successful run. No `absent()` twin: silent if the compactor metric disappears

### OtelSpanExportFailing

K8s only. Spans are dropped between collector and Jaeger after 15 minutes of
retries.

1. `kubectl -n "$NS" logs deploy/otel-collector`: look for export errors to `jaeger:4317`.
2. Check the `jaeger` Service has ready endpoints.
3. Once Jaeger answers, the alert clears after 10 minutes; dropped spans are not replayed.

## Writing a rule

See "Alerting" in [AGENTS.md](../../AGENTS.md#alerting) (aggregation, test case,
gate). Every rule carries `annotations.runbook_url` in
[alerting.yml](../../deploy/k8s/infra/config/alerting.yml), passed to Slack and
Pushover. `histogram_quantile` never
returns more than the largest finite bucket: the HTTP histogram goes up to 30s.

## Compose observability stack (parity with K8s)

Compose runs the same datasources as K8s, each one fed:

- **Logs**: `alloy` reads the containers through `docker-socket-proxy` (ADR-0011 amendment) and pushes to Loki with the K8s pipeline. Check: Grafana → Explore → Loki → `{component="api-gateway"}`.
- **Traces**: services export OTLP/HTTP straight to `jaeger:4318` (`OTEL_EXPORTER_OTLP_ENDPOINT`); there is no OTel collector in compose. UI on `JAEGER_PORT` (default 16686).
- **SVID expiry**: `blackbox-exporter` probes `/ping` of every service with its own SVID. `CertificateExpiry` carries the `service` label in both environments.

## Reloading the Prometheus configuration

Prometheus runs without `--web.enable-lifecycle` (issue #850): `POST /-/reload` and `/-/quit` answer 403/404 for any network client.

- K8s: `release.sh render` puts a checksum of the rules and config on the Prometheus and Alertmanager pods: a change rolls them (no reloader sidecar, issue #850).
- Compose: `docker kill --signal=HUP trading-prometheus` after editing `deploy/k8s/infra/config/alerting.yml` or `observability/prometheus.yml`.
