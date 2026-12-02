# Health Endpoint Standard

All trading-model services expose health check endpoints for Kubernetes probes.

## Standard Endpoints

| Endpoint        | Purpose                           | Probe Type                  | Expected Response                                   |
| --------------- | --------------------------------- | --------------------------- | --------------------------------------------------- |
| `/ping`         | Basic liveness                    | startupProbe, livenessProbe | `{"status":"ok"}` (HTTP 200)                        |
| `/health/ready` | Readiness (depends on downstream) | readinessProbe              | `{"status":"ok"}` (HTTP 200) or 503 if not ready    |
| `/health`       | Full health status                | Admin/debug                 | `{"status":"ok","uptime":N,...}` (service-specific) |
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

## Service-Specific Endpoints

All services expose **`GET /ping`** returning `{"status":"ok"}`.

Services with additional health endpoints:

| Service               | Endpoint       | Returns                                          |
| --------------------- | -------------- | ------------------------------------------------ |

## Implementation

Services use `createServiceServer` from `@trading-model/http/service-server-factory` which automatically mounts `GET /ping` (path constant `PING_PATH` in `packages/http/src/shared/constants.ts`).

For custom health endpoints, mount additional routes:

```typescript
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    // service-specific fields
  });
});
```

## Kubernetes Probe Configuration

Probes are plain-HTTP `httpGet` on port 3001 (`HEALTH_PORT`), never on the mTLS port 3000 ([ADR-0091](../adr/0091-plain-http-probe-listener.md)). `createServiceServer` starts that listener, which serves only `/ping` and `/health/ready`. From [`risk-execution.yaml`](../../deploy/k8s/services/risk-execution.yaml):

```yaml
livenessProbe:
  httpGet:
    path: /ping
    port: 3001
  periodSeconds: 15
  timeoutSeconds: 10
  failureThreshold: 3
readinessProbe:
  httpGet:
    path: /health/ready
    port: 3001
  initialDelaySeconds: 10
  periodSeconds: 10
  timeoutSeconds: 10
  successThreshold: 1
startupProbe:
  httpGet:
    path: /ping
    port: 3001
  initialDelaySeconds: 30
  periodSeconds: 5
  failureThreshold: 12
```

## Related

- [Architecture Standards](architecture-standards.md) — Service conventions
- [Operations](../operations/README.md) — Operational procedures
- [Kubernetes Deployment](../deployment/KUBERNETES.md) — K8s probe configuration
