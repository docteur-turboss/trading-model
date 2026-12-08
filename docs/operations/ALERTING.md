# Alerting

How an incident reaches a person, and how that path is kept honest.

```
services /metrics ─┐
backup exporter ───┼─► Prometheus ── rules (deploy/k8s/infra/config/alerting.yml) ──► Alertmanager ──► Slack #alerts / #alerts-warning
Alertmanager ──────┤                                                                     ├─► Pushover (critical)
Prometheus itself ─┘                                                                     └─► dead man's switch (Watchdog, every minute)
```

## Configuration

| What | Where |
| --- | --- |
| Rules | `deploy/k8s/infra/config/alerting.yml`, mounted by compose and the source of the K8s ConfigMap `prometheus-config` |
| Routing | `deploy/k8s/infra/config/alertmanager.yml`, mounted by compose and the source of the K8s ConfigMap `alertmanager-config` |
| Credentials, K8s | Secret `alertmanager-credentials` (keys `SLACK_WEBHOOK_URL`, `PUSHOVER_USER_KEY`, `PUSHOVER_TOKEN`, `DEADMAN_URL`), written by `deploy.yml` from the GitHub environment secrets `ALERTMANAGER_SLACK_WEBHOOK_URL`, `ALERTMANAGER_PUSHOVER_USER_KEY`, `ALERTMANAGER_PUSHOVER_TOKEN`, `ALERTMANAGER_DEADMAN_URL` |
| Credentials, compose | one file per key in `ALERTMANAGER_CREDENTIALS_DIR` (default `observability/alertmanager-credentials/`, git-ignored) |

Alertmanager reads the credential files when it sends, so a changed Secret
needs no restart. A deploy of staging or production fails at its first step
("Check alert notification secrets") and lists every missing one of the four
secrets `ALERTMANAGER_SLACK_WEBHOOK_URL`, `ALERTMANAGER_DEADMAN_URL`,
`ALERTMANAGER_PUSHOVER_USER_KEY`, `ALERTMANAGER_PUSHOVER_TOKEN`: a receiver
reading an absent file fails each notification and fires
`AlertmanagerNotificationsFailing`. Pushover is required too, so a real Pushover
outage in production is never masked by a skipped receiver.

### Dead man's switch

`Watchdog` always fires. Alertmanager sends it every minute to `DEADMAN_URL`, a
heartbeat check of an external service (healthchecks.io, Dead Man's Snitch,
Better Stack...) set to page when no heartbeat arrives for ~5 minutes. It is
the only alert that still works when Prometheus, Alertmanager, the cluster or
Slack is down: configure that external check to notify someone directly
(email, SMS, phone), not through this Alertmanager.

## Alerts on the alerting path

- `Watchdog`: the whole pipeline (through the external dead man's switch)
- `AlertmanagerNotificationsFailing`: a receiver that rejects notifications (wrong webhook, missing Pushover key): at least 50 % of an integration's attempts failed over 15 min. One transient failure (DNS timeout) retried by the next send does not fire; an integration with no traffic does not fire
- `PrometheusRuleEvaluationFailures`: a rule that cannot be evaluated
- `ServiceDown`: a scrape target that is down, Alertmanager and Prometheus included
- `EdgeProxyProbeFailing`: the edge-proxy `/ping` probe fails (it has no `up` series, so `ServiceDown` cannot see it)
- `ServiceTargetsMissing`: an application service with no `up` series at all (0 replicas, Pending pods, broken scrape config), which `up == 0` cannot see

Dead man's switch margin: `Watchdog` is re-sent every minute (`repeat_interval: 1m`), so an isolated failed send is made up the next minute. Configure the heartbeat service with a 1 min period and a grace period of at least 10 min, or one transient failure pages as a false positive.

## High availability (production)

ADR-0062: production runs Prometheus ×2 and Alertmanager ×2 (cluster on port 9094), so a drain or a release does not stop evaluation or notifications. Check: `kubectl exec alertmanager-0 -- wget -qO- localhost:9093/api/v2/status` shows `cluster.status: ready` and 2 peers. Grafana, Loki, Jaeger, blackbox-exporter and kube-state-metrics stay at one replica (consultation or a missed scrape, not detection). Deduplication relies on `alert_relabel_configs` dropping the `replica` label (expanded by default since Prometheus 3): both Prometheus send identical alerts to every ready pod (Service `alertmanager-ready`). Staging runs 1 of each.

## Loki and the trace pipeline

K8s retention is bounded like the compose: Loki's compactor deletes logs older
than 744 h (31 days), Jaeger keeps traces 72 h on its PVC (Badger), and the
OTel collector refuses data (`memory_limiter`) before an OOM kill. Observability
data is not backed up (`BACKUP_DR.md`).

- `LokiPushFailing`: Loki answers 5xx on push or discards samples for 10 min. Do: `kubectl logs sts/loki`; `kubectl exec sts/loki -- df -h /loki` (full PVC: check `LokiRetentionStale`)
- `LokiRetentionStale`: the compactor has not applied retention for 3 h. Do: `kubectl logs sts/loki`, look for compactor errors; the PVC drains at the next successful run

`LokiRetentionStale` has no `absent()` twin: if Loki is down or the compactor
metric disappears, the expression is empty and the alert stays silent. A down
Loki is already reported by `ServiceDown`.

### OtelSpanExportFailing

The collector (K8s only; compose exports straight to Jaeger, so the rule stays
silent there) reports `otelcol_exporter_send_failed_spans` on `:8888`. Spans
are being dropped between collector and Jaeger. The exporter retries for 15
minutes, so a Jaeger restart on a rollout (Badger start, up to 5 minutes) drops
nothing; the alert means Jaeger stayed unreachable longer.

1. `kubectl logs deploy/otel-collector`: look for export errors to `jaeger:4317`.
2. Check the `jaeger` Service has ready endpoints.
3. Once Jaeger answers, the alert clears after 10 minutes; dropped spans are not replayed.

## Business alerts that health checks miss

A service can answer `/health/ready` while doing nothing useful: from launch to
2026-10-26 the scraper tracked no symbol and nobody was told.

The business alerts (collector and trainer leases, market data, signals, bus,
audit chain, risk-execution, decision-consumer, retention) are listed with
their severity in [Alert → runbook](#alert--runbook); the runbook section of
each alert says when it fires.

## Alert → runbook

Every rule carries `annotations.runbook_url`: the absolute GitHub URL, on
`main`, of its procedure (with the section anchor when the file covers several
alerts). Alertmanager passes it to Slack and Pushover, so the page links the
procedure. `scripts/observability-gate.mjs` fails on a rule without it, on a
file absent from the repository, or on an anchor that matches no heading.

| Alert | Severity | Runbook |
| --- | --- | --- |
| `SLOAvailabilityFastBurn` | critical | [runbook-latency-and-errors#higherrorrate](runbooks/runbook-latency-and-errors.md#higherrorrate) |
| `SLOAvailabilitySlowBurn` | warning | [runbook-latency-and-errors#higherrorrate](runbooks/runbook-latency-and-errors.md#higherrorrate) |
| `SLOLatencyFastBurn` | critical | [runbook-latency-and-errors#slolatencyfastburn](runbooks/runbook-latency-and-errors.md#slolatencyfastburn) |
| `SLOLatencySlowBurn` | warning | [runbook-latency-and-errors#which-alert-tells-what](runbooks/runbook-latency-and-errors.md#which-alert-tells-what) |
| `SLOErrorBudgetLow` | warning | [runbook-latency-and-errors#slo-error-budget-low](runbooks/runbook-latency-and-errors.md#slo-error-budget-low) |
| `ServiceDown` | critical | [runbook-service-down](runbooks/runbook-service-down.md) |
| `EdgeProxyProbeFailing` | critical | [runbook-service-down#edge-proxy-probe-failing](runbooks/runbook-service-down.md#edge-proxy-probe-failing) |
| `ServiceTargetsMissing` | critical | [runbook-service-down#no-scrape-target](runbooks/runbook-service-down.md#no-scrape-target) |
| `CertificateExpiry` | critical | [runbook-certificate-expiry](runbooks/runbook-certificate-expiry.md) |
| `SpireSvidSigningFailing` | critical | [runbook-certificate-expiry#spiresvidsigningfailing](runbooks/runbook-certificate-expiry.md#spiresvidsigningfailing) |
| `HttpCircuitBreakerRejecting` | warning | [runbook-circuit-breaker-open#symptom](runbooks/runbook-circuit-breaker-open.md#symptom) |
| `ErrorLogBurst` | warning | [runbook-latency-and-errors#errorlogburst](runbooks/runbook-latency-and-errors.md#errorlogburst) |
| `HighMemoryUsage` | warning | [runbook-service-down#1-oomkilled-out-of-memory](runbooks/runbook-service-down.md#1-oomkilled-out-of-memory) |
| `BackupFailed` | critical | [BACKUP_DR#monitoring](../deployment/BACKUP_DR.md#monitoring) |
| `SealedSecretsKeyBackupStale` | warning | [BACKUP_DR#sealedsecretskeybackupstale](../deployment/BACKUP_DR.md#sealedsecretskeybackupstale) |
| `BackupJobStale` | warning | [BACKUP_DR#monitoring](../deployment/BACKUP_DR.md#monitoring) |
| `BackupIncrementalStale` | critical | [BACKUP_DR#monitoring](../deployment/BACKUP_DR.md#monitoring) |
| `BackupIncrementalMissing` | warning | [BACKUP_DR#monitoring](../deployment/BACKUP_DR.md#monitoring) |
| `BackupIncrementalFailed` | warning | [BACKUP_DR#monitoring](../deployment/BACKUP_DR.md#monitoring) |
| `BackupPitrGap` | critical | [BACKUP_DR#point-in-time-chain-broken](../deployment/BACKUP_DR.md#point-in-time-chain-broken) |
| `BackupMetricsAbsent` | warning | [BACKUP_DR#monitoring](../deployment/BACKUP_DR.md#monitoring) |
| `BackupComponentMissing` | warning | [BACKUP_DR#monitoring](../deployment/BACKUP_DR.md#monitoring) |
| `BackupUnencrypted` | critical | [BACKUP_DR#monitoring](../deployment/BACKUP_DR.md#monitoring) |
| `BackupOffsiteCopyFailed` | critical | [BACKUP_DR#monitoring](../deployment/BACKUP_DR.md#monitoring) |
| `BackupVolumeFilling` | warning | [BACKUP_DR#monitoring](../deployment/BACKUP_DR.md#monitoring) |
| `BackupOffsiteBucketLarge` | warning | [BACKUP_DR#monitoring](../deployment/BACKUP_DR.md#monitoring) |
| `ApiAuthFailuresHigh` | warning | [runbook-auth-failures#apiauthfailureshigh](runbooks/runbook-auth-failures.md#apiauthfailureshigh) |
| `MtlsAclDenials` | warning | [runbook-auth-failures#mtlsacldenials](runbooks/runbook-auth-failures.md#mtlsacldenials) |
| `AuditChainBroken` | critical | [runbook-audit-chain-broken#auditchainbroken](runbooks/runbook-audit-chain-broken.md#auditchainbroken) |
| `AuditChainVerificationStale` | warning | [runbook-audit-chain-broken#auditchainverificationstale](runbooks/runbook-audit-chain-broken.md#auditchainverificationstale) |
| `AuditChainAnchoringStale` | warning | [runbook-audit-chain-broken#auditchainanchoringstale](runbooks/runbook-audit-chain-broken.md#auditchainanchoringstale) |
| `AuditChainNotAnchored` | warning | [runbook-audit-chain-broken#auditchainnotanchored](runbooks/runbook-audit-chain-broken.md#auditchainnotanchored) |
| `MessageDeliveryLowSuccessRate` | critical | [runbook-message-bus-outage](runbooks/runbook-message-bus-outage.md) |
| `BusDeadLetters` | warning | [runbook-message-bus-outage#4-dead-letters-stuck-refused-or-lost](runbooks/runbook-message-bus-outage.md#4-dead-letters-stuck-refused-or-lost) |
| `MessagesUnrouted` | warning | [runbook-message-bus-outage#6-no-subscriber-on-a-topic](runbooks/runbook-message-bus-outage.md#6-no-subscriber-on-a-topic) |
| `JournalEntriesTrimmed` | critical | [runbook-message-bus-outage#5-journal-entries-trimmed-before-delivery](runbooks/runbook-message-bus-outage.md#5-journal-entries-trimmed-before-delivery) |
| `JournalBacklogOld` | warning | [runbook-message-bus-outage#3-backlog-of-a-subscriber](runbooks/runbook-message-bus-outage.md#3-backlog-of-a-subscriber) |
| `TrainingCompletionRateLow` | warning | [runbook-trainer#trainingcompletionratelow](runbooks/runbook-trainer.md#trainingcompletionratelow) |
| `TrainingCompletionRateCritical` | critical | [runbook-trainer#trainingcompletionratelow](runbooks/runbook-trainer.md#trainingcompletionratelow) |
| `EventLoopLagHigh` | warning | [runbook-infrastructure#eventlooplaghigh](runbooks/runbook-infrastructure.md#eventlooplaghigh) |
| `DbIndexBuildFailed` | warning | [runbook-infrastructure#dbindexbuildfailed](runbooks/runbook-infrastructure.md#dbindexbuildfailed) |
| `TrainerNoLeader` | warning | [runbook-trainer#trainernoleader](runbooks/runbook-trainer.md#trainernoleader) |
| `TrainerNoLeaderProlonged` | warning | [runbook-trainer#trainernoleader](runbooks/runbook-trainer.md#trainernoleader) |
| `MarketDataStale` | critical | [runbook-market-data-stale](runbooks/runbook-market-data-stale.md) |
| `ScrapeCyclesFailing` | warning | [runbook-market-data-stale](runbooks/runbook-market-data-stale.md) |
| `SymbolMarketDataStale` | warning | [runbook-market-data-stale#symbolmarketdatastale](runbooks/runbook-market-data-stale.md#symbolmarketdatastale) |
| `BinanceRestrictedLocation` | critical | [runbook-market-data-stale](runbooks/runbook-market-data-stale.md) |
| `BinanceQuarantined` | critical | [runbook-market-data-stale](runbooks/runbook-market-data-stale.md) |
| `SignalCollectionFailing` | warning | [runbook-market-data-stale#signalcollectionfailing](runbooks/runbook-market-data-stale.md#signalcollectionfailing) |
| `SignalSourceStale` | warning | [runbook-market-data-stale#signalsourcestale](runbooks/runbook-market-data-stale.md#signalsourcestale) |
| `TrainerMarketDataStale` | warning | [runbook-market-data-stale](runbooks/runbook-market-data-stale.md) |
| `TrainerNoModelStored` | critical | [runbook-trainer#trainernomodelstored](runbooks/runbook-trainer.md#trainernomodelstored) |
| `ModelArtifactWriteFailing` | warning | [runbook-trainer#modelartifactwritefailing](runbooks/runbook-trainer.md#modelartifactwritefailing) |
| `ModelBelowBuyAndHold` | warning | [runbook-trainer#modelbelowbuyandhold](runbooks/runbook-trainer.md#modelbelowbuyandhold) |
| `TrainerFeatureDrift` | warning | [runbook-trainer#trainerfeaturedrift](runbooks/runbook-trainer.md#trainerfeaturedrift) |
| `KubePodCrashLooping` | warning | [runbook-infrastructure#kubepodcrashlooping](runbooks/runbook-infrastructure.md#kubepodcrashlooping) |
| `KubeContainerOOMKilled` | warning | [runbook-infrastructure#kubecontaineroomkilled](runbooks/runbook-infrastructure.md#kubecontaineroomkilled) |
| `KubeContainerMemoryNearLimit` | warning | [runbook-infrastructure#kubecontaineroomkilled](runbooks/runbook-infrastructure.md#kubecontaineroomkilled) |
| `KubeWorkloadUnavailable` | critical | [runbook-infrastructure#kubeworkloadunavailable](runbooks/runbook-infrastructure.md#kubeworkloadunavailable) |
| `KubePodPending` | warning | [runbook-infrastructure#kubepodpending](runbooks/runbook-infrastructure.md#kubepodpending) |
| `KubePersistentVolumeFillingUp` | warning | [runbook-infrastructure#kubepersistentvolumefillingup](runbooks/runbook-infrastructure.md#kubepersistentvolumefillingup) |
| `NodeFilesystemAlmostFull` | warning | [runbook-infrastructure#nodefilesystemalmostfull](runbooks/runbook-infrastructure.md#nodefilesystemalmostfull) |
| `MySQLDown` | critical | [runbook-infrastructure#mysqldown](runbooks/runbook-infrastructure.md#mysqldown) |
| `MySQLSecureTransportOff` | warning | [runbook-infrastructure#mysqlsecuretransportoff](runbooks/runbook-infrastructure.md#mysqlsecuretransportoff) |
| `RedisDown` | critical | [runbook-infrastructure#redisdown](runbooks/runbook-infrastructure.md#redisdown) |
| `RedisMemoryHigh` | warning | [runbook-infrastructure#redismemoryhigh](runbooks/runbook-infrastructure.md#redismemoryhigh) |
| `RedisReplicasMissing` | warning | [runbook-infrastructure#redisreplicasmissing](runbooks/runbook-infrastructure.md#redisreplicasmissing) |
| `StatefulSetStuckOnOldRevision` | warning | [runbook-infrastructure#statefulsetstuckonoldrevision](runbooks/runbook-infrastructure.md#statefulsetstuckonoldrevision) |
| `RedisSentinelQuorumLost` | critical | [runbook-infrastructure#redissentinelquorumlost](runbooks/runbook-infrastructure.md#redissentinelquorumlost) |
| `MongoDBDown` | critical | [runbook-infrastructure#mongodbdown](runbooks/runbook-infrastructure.md#mongodbdown) |
| `MongoDBReplicaSetMemberUnhealthy` | warning | [runbook-infrastructure#mongodbreplicasetmemberunhealthy](runbooks/runbook-infrastructure.md#mongodbreplicasetmemberunhealthy) |
| `MongoDBReplicaSetNoPrimary` | critical | [runbook-infrastructure#mongodbreplicasetnoprimary](runbooks/runbook-infrastructure.md#mongodbreplicasetnoprimary) |
| `CollectorNoLeader` | critical | [runbook-market-data-stale#collectornoleader](runbooks/runbook-market-data-stale.md#collectornoleader) |
| `BusPublisherRejected` | critical | [runbook-message-bus-outage#7-entries-dropped-unreadable-or-publisher-rejected](runbooks/runbook-message-bus-outage.md#7-entries-dropped-unreadable-or-publisher-rejected) |
| `BusJournalUnreadable` | warning | [runbook-message-bus-outage#7-entries-dropped-unreadable-or-publisher-rejected](runbooks/runbook-message-bus-outage.md#7-entries-dropped-unreadable-or-publisher-rejected) |
| `ModelPublishFailing` | warning | [runbook-trainer#modelpublishfailing](runbooks/runbook-trainer.md#modelpublishfailing) |
| `TrainerSignalReadErrors` | warning | [runbook-trainer#trainersignalreaderrors](runbooks/runbook-trainer.md#trainersignalreaderrors) |
| `AuditChainCollisionsExhausted` | warning | [runbook-audit-chain-broken#auditchaincollisionsexhausted](runbooks/runbook-audit-chain-broken.md#auditchaincollisionsexhausted) |
| `KillSwitchEngaged` | critical | [runbook-risk-execution#killswitchengaged](runbooks/runbook-risk-execution.md#killswitchengaged) |
| `RiskDrawdownApproaching` | warning | [runbook-risk-execution#riskdrawdownapproaching](runbooks/runbook-risk-execution.md#riskdrawdownapproaching) |
| `ModelDrawdownAboveTest` | warning | [runbook-risk-execution#modeldrawdownabovetest](runbooks/runbook-risk-execution.md#modeldrawdownabovetest) |
| `RiskTickFailing` | warning | [runbook-risk-execution#risktickfailing](runbooks/runbook-risk-execution.md#risktickfailing) |
| `RiskIntentSlow` | warning | [runbook-risk-execution#riskintentslow](runbooks/runbook-risk-execution.md#riskintentslow) |
| `RiskOutboxDropped` | critical | [runbook-risk-execution#riskoutboxdropped](runbooks/runbook-risk-execution.md#riskoutboxdropped) |
| `RiskOutboxPending` | warning | [runbook-risk-execution#riskoutboxpending](runbooks/runbook-risk-execution.md#riskoutboxpending) |
| `ReconciliationMismatch` | critical | [runbook-risk-execution#reconciliationmismatch](runbooks/runbook-risk-execution.md#reconciliationmismatch) |
| `RiskRejectRatioHigh` | warning | [runbook-risk-execution#riskrejectratiohigh](runbooks/runbook-risk-execution.md#riskrejectratiohigh) |
| `DecisionPassFailing` | warning | [runbook-risk-execution#decisionpassfailing](runbooks/runbook-risk-execution.md#decisionpassfailing) |
| `DecisionIntentsRejected` | warning | [runbook-risk-execution#decisionintentsrejected](runbooks/runbook-risk-execution.md#decisionintentsrejected) |
| `RiskMarketDataStale` | warning | [runbook-risk-execution#riskmarketdatastale](runbooks/runbook-risk-execution.md#riskmarketdatastale) |
| `RetentionFailed` | warning | [BACKUP_DR#retention-job](../deployment/BACKUP_DR.md#retention-job) |
| `RetentionStale` | warning | [BACKUP_DR#retention-job](../deployment/BACKUP_DR.md#retention-job) |
| `AlertmanagerNotificationsFailing` | critical | [ALERTING#alerts-on-the-alerting-path](ALERTING.md#alerts-on-the-alerting-path) |
| `PrometheusRuleEvaluationFailures` | critical | [ALERTING#alerts-on-the-alerting-path](ALERTING.md#alerts-on-the-alerting-path) |
| `LokiPushFailing` | warning | [ALERTING#loki-and-the-trace-pipeline](ALERTING.md#loki-and-the-trace-pipeline) |
| `LokiRetentionStale` | warning | [ALERTING#loki-and-the-trace-pipeline](ALERTING.md#loki-and-the-trace-pipeline) |
| `OtelSpanExportFailing` | warning | [ALERTING#otelspanexportfailing](ALERTING.md#otelspanexportfailing) |
| `Watchdog` | none | [ALERTING#dead-mans-switch](ALERTING.md#dead-mans-switch) |

## Writing a rule

- Aggregate before dividing: `sum by (job) (rate(errors[5m])) / sum by (job) (rate(all[5m]))`.
  Dividing raw series matches each 5xx series with itself and reports 100%
  on a single error.
- A ratio whose numerator may not exist (no success yet, nothing published)
  needs `(numerator or denominator * 0)`, otherwise it never fires.
- `histogram_quantile` needs `sum by (job, le)` and never returns more than the
  largest finite bucket: the HTTP histogram goes up to 30s.
- Every rule change goes with a case in `tests/alerts/alerting.test.yml`
  (`bash tests/alerts/run.sh`, CI job `observability`). The same tests fail on
  the rules as they were before 2026-10-28.
- Every rule has a `runbook_url` to a procedure of the repository (add a
  section to a runbook, or a new runbook in `runbooks/`, in the same change),
  and a line in the table above.
- `scripts/observability-gate.mjs` checks that every metric a rule
  reads is emitted and that every `runbook_url` leads to an existing file and
  heading, and refuses inline receiver credentials. It also fails on a dashboard
  query (named by file and panel) that reads a metric nobody emits, on a
  Grafana datasource whose host is no compose service / K8s Service, and on a
  `probe_*` rule without a blackbox job (`metrics_path: /probe`) in compose or K8s.

## Compose observability stack (parity with K8s)

Compose runs the same datasources as K8s, each one fed:

- **Logs**: `promtail` reads the compose containers through the Docker API of `docker-socket-proxy` (the only holder of `/var/run/docker.sock`, read-only mount; the proxy only allows GET `/containers/json`, `/networks`, `/containers/{id}/json` and `/containers/{id}/logs`, for the containers of the compose project only, inspect without `Env`, ADR-0011 amendment) and pushes to Loki with the K8s `json` pipeline (labels `component`, `job`, `container`, `level`). Check: Grafana → Explore → Loki → `{component="api-gateway"}`.
- **Traces**: services export OTLP/HTTP straight to `jaeger:4318` (`OTEL_EXPORTER_OTLP_ENDPOINT`); there is no OTel collector in compose. UI on `JAEGER_PORT` (default 16686).
- **SVID expiry**: `blackbox-exporter` probes `/ping` of every service with its own SVID (`spiffe-helper-blackbox`, SPIRE entry `blackbox-exporter` made by `spire-bootstrap`). `/ping` answers before the ACL, so any valid SVID passes. `CertificateExpiry` carries the `service` label in both environments (one target per service in `observability/prometheus.yml` and `deploy/k8s/infra/prometheus.yaml`).

## Reloading the Prometheus configuration

Prometheus runs without `--web.enable-lifecycle` (issue #850): `POST /-/reload` and `/-/quit` answer 403/404 for any network client.

- K8s: `prometheus-config` is hash-suffixed, so a changed rule file changes the pod template and `kubectl apply` rolls the StatefulSet (issue #2825); no in-pod reload.
- Compose: `docker kill --signal=HUP trading-prometheus` after editing `observability/*.yml`.
