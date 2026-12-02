# Runbook: High Latency or Error Rate

**Alerts:** `SLOLatencyFastBurn` (critical),
`SLOLatencySlowBurn` (warning), `SLOAvailabilityFastBurn` (critical),
`SLOAvailabilitySlowBurn` (warning).

All of them read the shared HTTP middleware metrics of every service
(`packages/http`, `http_request_duration_seconds` and
`http_requests_total`, labels `method`, `path`, `status`), grouped by scrape
`job`. Targets and error budgets: [slo.md](../slo.md).

## Which alert tells what

| Alert | Fires when |
| --- | --- |
| `SLOLatencyFastBurn` | P95 of a job above 5 s over 5 min, for 2 min |
| `SLOLatencySlowBurn` | P95 above 3 s over 1 h, for 10 min |
| `SLOAvailabilityFastBurn` | 5xx ratio above 14.4% over 1 h **and** 5 min, for 2 min |
| `SLOAvailabilitySlowBurn` | 5xx ratio above 6% over 6 h **and** 30 min, for 15 min |

`/ping`, `/health/ready` and `/metrics` are excluded from the SLO ratios and from the latency P95.

The histogram stops at 30 s (largest finite bucket): a P95 of 30 s means
"30 s or more", usually timeouts.

## SLOLatencyFastBurn

### Symptom

A service answers, but slowly: callers time out, their circuit breakers or
retries kick in, and 5xx often follow (`SLOAvailabilityFastBurn`).

### Diagnosis

```bash
NS=trading-model
JOB=<job label of the alert>
# 1. Which routes are slow (P95 per path over 5 min)
kubectl -n $NS exec prometheus-0 -c prometheus -- wget -qO- \
  "http://localhost:9090/api/v1/query?query=histogram_quantile(0.95,sum by (path,le) (rate(http_request_duration_seconds_bucket{job=\"$JOB\"}[5m])))"

# 2. Saturation: CPU throttling, memory, restarts
kubectl -n $NS top pods -l app.kubernetes.io/component=$JOB
kubectl -n $NS get pods -l app.kubernetes.io/component=$JOB

# 3. Dependencies: errors and timeouts in the logs
kubectl -n $NS logs deploy/$JOB --tail=200 | grep -iE "timeout|ECONN|slow|circuit"

# 4. The service itself (prefix with `time` for the latency)
kubectl exec -n $NS deployment/$JOB -c $JOB -- \
  wget -qO- http://localhost:3001/health/ready
```

Compose: `docker exec <container> wget -qO- http://localhost:3001/<route>` (containers and routes:
[on-call.md](../on-call.md#health-check-endpoints)).

Common causes:

1. **A slow dependency**: MongoDB, MySQL or Redis (see
   [runbook-database-failover](runbook-database-failover.md)), Binance for the
   scraper, Redis for publishers (see
   [runbook-message-bus-outage](runbook-message-bus-outage.md)). The slow path
   of step 1 names it.
2. **CPU throttling or GC pressure**: `kubectl top` near the limit, or
   `HighMemoryUsage` firing on the same job.
3. **A heavy request**: one `path` alone is slow (large `GET /dlq` page, a
   market data range without limit).
4. **A recent deploy**: compare with `kubectl -n $NS rollout history deploy/$JOB`.

### Remediation

- Dependency: fix it with its runbook; latency drops by itself.
- Saturation: scale out (`kubectl -n $NS scale deploy/$JOB --replicas=<n>`, or
  raise the HPA maximum) or raise the CPU / memory limits.
- Recent deploy: roll back
  ([runbook-deployment-failure](runbook-deployment-failure.md)).

The alert resolves once the 5 min P95 stays under 5 s.

## HighErrorRate

### Symptom

More than the target share of the requests of a job end in 5xx.

### Diagnosis

```bash
# Which routes and status codes fail
kubectl -n $NS exec prometheus-0 -c prometheus -- wget -qO- \
  "http://localhost:9090/api/v1/query?query=sum by (path,status) (rate(http_requests_total{job=\"$JOB\",status=~\"5..\"}[5m]))"
kubectl -n $NS logs deploy/$JOB --tail=200 | grep -iE "\"level\":\"error\"|error"
```

- `503` on `/health/ready` or every route: a dependency is down (readiness
  check names it in the response body, which `wget` drops on a 503: read it with
  `kubectl -n $NS exec deploy/$JOB -c $JOB -- node -e 'fetch("http://localhost:3001/health/ready").then(r=>r.text()).then(console.log)'`).
- `502` / `504` from api-gateway: the target service is down or slow
  (`ServiceDown`, `SLOLatencyFastBurn` on that job).
- `500` on one route: a bug; the log line carries the stack.

### Remediation

Fix the dependency, roll back a bad deploy
([runbook-deployment-failure](runbook-deployment-failure.md)) or restart a
stuck pod (`kubectl -n $NS rollout restart deploy/$JOB`). A burn-rate alert
consumes error budget: apply the [error budget policy](../slo.md#error-budget-policy).

## ErrorLogBurst

`ErrorLogBurst` (warning): more than 20 `error` log lines in 15 min on a job,
for 10 min. `log_messages_total{level}` counts every line the logger writes, so
it also covers failures that have no metric of their own.

```bash
kubectl -n $NS logs deploy/$JOB --since=15m | grep '"level":"error"\|ERROR' | sort | uniq -c | sort -rn | head
```

Fix the most frequent message with the runbook of its dependency. If the
errors are expected (known noisy dependency), lower the log level of that
message instead of raising the threshold.

## SLO error budget low

### Symptom

`SLOErrorBudgetLow`: less than 20% of the 30-day availability error budget
(99%) remains for a job. Budget remaining = `(1 - error ratio / 0.01) * 100`,
from the recording rule `slo:sli_error:ratio_rate30d` (Grafana: SLO dashboard,
"Error Budget Remaining").

### Remediation

Apply the [error budget policy](../slo.md#error-budget-policy): below 20%, full
freeze except critical fixes and rollbacks, and a postmortem. Find the cause with
the [HighErrorRate](#higherrorrate) diagnosis; the budget recovers only as old
errors leave the 30-day window.

## Escalation

- Critical burn-rate alert not resolved in 15 minutes: open an incident
  ([incident-response.md](../incident-response.md)), escalate to the
  Engineering Manager.
- Slow-burn warnings only: handle during business hours, report the budget
  consumed in the next SLO review.
