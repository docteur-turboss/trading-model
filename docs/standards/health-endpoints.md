# Health Endpoint Standard

All trading-model services expose health check endpoints for Kubernetes probes.

## Standard Endpoints

| Endpoint        | Purpose                           | Probe Type                  | Expected Response                                   |
| --------------- | --------------------------------- | --------------------------- | --------------------------------------------------- |
| `/ping`         | Basic liveness                    | startupProbe, livenessProbe | `{"status":"ok"}` (HTTP 200)                        |
| `/health/ready` | Readiness (depends on downstream) | readinessProbe              | `{"status":"ok"}` (HTTP 200) or 503 if not ready    |
| `/metrics`      | Prometheus metrics                | Prometheus scrape           | OpenMetrics text format                             |

## Probe Configuration

### Liveness (`/ping`)

- Lightweight, no dependency checks
- Must return HTTP 200 if the process is alive
- Used by: `livenessProbe`, `startupProbe`

### Readiness (`/health/ready`)

- Checks dependencies (DB, Redis)
- Returns 200 when ready to serve traffic, 503 otherwise
- Used by: `readinessProbe`

### Startup (`/ping`)

- Uses same endpoint as liveness but with generous timeout

## Implementation

Services use `createServiceServer` from `@trading-model/http/service-server-factory` which automatically mounts `GET /ping` (path constant `PING_PATH` in `packages/http/src/shared/constants.ts`) and, when `readiness` checks are given, `GET /health/ready`. The kubelet probes hit a separate plain-HTTP listener on port 3001 (`HEALTH_PORT`, [ADR-0091](../adr/0091-plain-http-probe-listener.md)) that serves only these two paths; `/metrics` stays on the HTTPS port 3000.

## Kubernetes Probe Configuration

```yaml
startupProbe:
  httpGet:
    path: /ping
    port: 3001
  initialDelaySeconds: 10
  periodSeconds: 5
  failureThreshold: 30

livenessProbe:
  httpGet:
    path: /ping
    port: 3001
  periodSeconds: 15
  timeoutSeconds: 5

readinessProbe:
  httpGet:
    path: /health/ready
    port: 3001
  periodSeconds: 10
  timeoutSeconds: 3
```

## Related

- [Architecture Standards](architecture-standards.md) — Service conventions
- [Operations](../operations/README.md) — Operational procedures
- [Kubernetes Deployment](../deployment/KUBERNETES.md) — K8s probe configuration
