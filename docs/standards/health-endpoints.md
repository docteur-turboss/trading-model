# Health Endpoint Standard

All trading-model services expose health check endpoints for Kubernetes probes.

## Standard Endpoints

| Endpoint        | Purpose                           | Probe Type                  | Expected Response                                   |
| --------------- | --------------------------------- | --------------------------- | --------------------------------------------------- |
| `/ping`         | Basic liveness                    | startupProbe, livenessProbe | `{"status":"ok"}` (HTTP 200)                        |
| `/health/ready` | Readiness (depends on downstream) | readinessProbe              | `{"status":"ok","checks":{…}}` (200), or 503 with `"status":"error"` when a check fails or exceeds 2 s |
| `/metrics`      | Prometheus metrics                | Prometheus scrape           | OpenMetrics text format                             |

## Implementation

Services use `createServiceServer` from `@trading-model/runtime-http/service-server-factory` which automatically mounts `GET /ping` (path constant `PING_PATH` in `packages/runtime-http/src/shared/constants.ts`), and `GET /health/ready` when readiness checks are given.

## Kubernetes Probe Configuration

Probes are plain-HTTP `httpGet` on port 3001 (`HEALTH_PORT`), never on the mTLS port 3000 ([ADR-0091](../adr/0091-plain-http-probe-listener.md)). `createServiceServer` starts that listener, which serves only `/ping` and `/health/ready`. Liveness and startup call `/ping` (no dependency check), readiness calls `/health/ready`. Probe timings: [`services.yaml`](../../deploy/helm/trading-model/templates/services.yaml); per-check timeout: `CHECK_TIMEOUT_MS` in [`readiness.ts`](../../packages/runtime-http/src/readiness.ts).
