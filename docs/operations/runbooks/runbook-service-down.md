# Runbook: Service Down

**Severity:** L1  
**Alert:** `ServiceDown`  
**Affected:** Any trading-model service

## Detection

- Prometheus alert `ServiceDown` fires
- Grafana dashboard shows `up == 0` for a target
- Clients report connection errors to a specific service

## Initial Triage

```bash
# 1. Confirm the service is actually down
kubectl get pods -n trading-model -l app.kubernetes.io/component=<service-name>

# 2. Check pod status and events
kubectl describe pod -n trading-model -l app.kubernetes.io/component=<service-name>

# 3. Check logs
kubectl logs -n trading-model deployment/<service-name> --tail=50 --previous
kubectl logs -n trading-model deployment/<service-name> --tail=50
```

## Common Causes

### 1. OOMKilled (Out of Memory)

**Symptoms:** Pod status `OOMKilled`, `CrashLoopBackOff`  
**Check:** `kubectl describe pod -n trading-model <pod> | grep -A5 "Last State"`  
**Fix:**

```bash
# Increase memory limits
kubectl patch deployment -n trading-model <service-name> -p \
  '{"spec":{"template":{"spec":{"containers":[{"name":"<service>","resources":{"limits":{"memory":"<new-limit>"}}}]}}}}'
```

### 2. Other causes

- `CrashLoopBackOff`: [runbook-infrastructure#kubepodcrashlooping](runbook-infrastructure.md#kubepodcrashlooping).
- `Pending`, `ImagePullBackOff` (wrong tag or registry access): [runbook-infrastructure#kubepodpending](runbook-infrastructure.md#kubepodpending).
- mTLS handshake errors, SVID expired: [runbook-certificate-expiry](runbook-certificate-expiry.md).

The port 3001 health check below does not use TLS: also check that the logs show no new TLS error.

## Recovery Verification

After applying the fix, verify:

```bash
# 1. Pod is running
kubectl get pods -n trading-model -l app.kubernetes.io/component=<service-name>

# 2. Health endpoint responds
kubectl exec -n trading-model deployment/<service-name> -c <service-name> -- \
  wget -qO- http://localhost:3001/ping

# 3. Dependent services are healthy
# 4. Alertmanager alert resolves
# 5. E2E smoke tests pass
```

## Escalation

If the service does not recover within 15 minutes:

1. Open an incident ([incident-response.md](../incident-response.md))
2. In severe cases, route traffic away from affected service

## No scrape target

**Alert:** `ServiceTargetsMissing` (critical, 5 min). Fires when a job has no `up` series, so `ServiceDown` (`up == 0`) stays silent. Covers the 7 application services; the two alerts never fire together for a job (series absent vs series at 0). `financial-scraper-collector` (K8s only) is covered by `CollectorNoLeader` and `MarketDataStale`.

```bash
kubectl get deploy,pods -n trading-model -l app.kubernetes.io/component=<job>   # replicas 0? Pending?
kubectl describe pod -n trading-model -l app.kubernetes.io/component=<job>      # scheduling events
```

Compose: `docker compose ps <job>`. Also check the scrape config and `/targets` in Prometheus for the job.

## Edge-proxy probe failing

**Alert:** `EdgeProxyProbeFailing` (critical, 2 min). The edge-proxy is scraped by no job, so only the blackbox `/ping` probe (`http://edge-proxy:8080/ping`) sees it down. The cause of 502/504/429 is in its access log (`upstream_status`, `upstream_connect_time`).

```bash
kubectl get deploy,pods -n trading-model -l app.kubernetes.io/component=edge-proxy
kubectl logs -n trading-model -l app.kubernetes.io/component=edge-proxy --tail=50
```

Compose: `docker compose ps edge-proxy`.
