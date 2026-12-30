# Runbook: Service Down

**Severity:** L1  
**Alert:** `ServiceDown`  
**Affected:** Any trading-model service

```bash
NS=trading-model-staging
```

## Initial Triage

```bash
# 1. Confirm the service is actually down
kubectl get pods -n "$NS" -l app.kubernetes.io/component=<service-name>

# 2. Check pod status and events
kubectl describe pod -n "$NS" -l app.kubernetes.io/component=<service-name>

# 3. Check logs
kubectl logs -n "$NS" -l app.kubernetes.io/component=<service-name> --tail=50 --previous
kubectl logs -n "$NS" -l app.kubernetes.io/component=<service-name> --tail=50
```

## Common Causes

### 1. OOMKilled (Out of Memory)

Steps: [runbook-infrastructure#kubecontaineroomkilled](runbook-infrastructure.md#kubecontaineroomkilled). A service limit is `services.<service-name>.resources.limits.memory` in `deploy/helm/trading-model/values.yaml` (or `values-<env>.yaml`), then deploy: a `kubectl patch` is erased by the next Helm upgrade.

### 2. Other causes

- `CrashLoopBackOff`: [runbook-infrastructure#kubepodcrashlooping](runbook-infrastructure.md#kubepodcrashlooping).
- `Pending`, `ImagePullBackOff` (wrong tag or registry access): [runbook-infrastructure#kubepodpending](runbook-infrastructure.md#kubepodpending).
- mTLS handshake errors, SVID expired: [runbook-certificate-expiry](runbook-certificate-expiry.md).

The port 3001 health check below does not use TLS: also check that the logs show no new TLS error.

## Recovery Verification

```bash
# 1. Pod is running
kubectl get pods -n "$NS" -l app.kubernetes.io/component=<service-name>

# 2. Health endpoint responds (/ping or /health/ready per service): on-call.md#health-check-endpoints

# 3. Dependent services are healthy
# 4. Alertmanager alert resolves
# 5. E2E smoke tests pass
```

Not recovered within 15 minutes: open an [incident](../on-call.md).

## No scrape target

**Alert:** `ServiceTargetsMissing` (critical, 5 min): a job has no `up` series, so `ServiceDown` stays silent.

```bash
kubectl get deploy,pods -n "$NS" -l app.kubernetes.io/component=<job>   # replicas 0? Pending?
kubectl describe pod -n "$NS" -l app.kubernetes.io/component=<job>      # scheduling events
```

`alloy` (no logs reach Loki while it is down): `kubectl get ds,pods -n trading-model-node`. Compose: `docker compose ps <job>`. Also check the scrape config and `/targets` in Prometheus for the job.

## Edge-proxy probe failing

**Alert:** `EdgeProxyProbeFailing` (critical, 2 min): the blackbox probe of `http://edge-proxy:8080/health/ready` (proxied to the api-gateway readiness) fails. The cause of 502/504/429 is in its access log (`upstream_status`, `upstream_connect_time`).

```bash
kubectl get deploy,pods -n "$NS" -l app.kubernetes.io/component=edge-proxy
kubectl logs -n "$NS" -l app.kubernetes.io/component=edge-proxy --tail=50
```

Compose: `docker compose ps edge-proxy`.

## Admin interface down

**Alert:** `AdminInterfaceDown` (critical, 2 min): the blackbox probe of `https://admin-interface:3000/ping` fails. A normal restart is shorter than the 2 min delay.

```bash
kubectl get deploy,pods -n "$NS" -l app.kubernetes.io/component=admin-interface
kubectl logs -n "$NS" -l app.kubernetes.io/component=admin-interface --tail=50
```

Compose: `docker compose ps admin-interface`.
