# @trading-model/runtime-http — HTTP Platform

Express middleware (mTLS identity and authorization, correlation id, ACL), response helpers, the outbound `HttpClient` and the concrete logging pipeline.

## Dependency rule

Depends on `primitives`, `contracts` (+ `express`, `zod`, `prom-client`, `helmet`, OpenTelemetry API and SDK). `model-runtime` and the services depend on it, so it must not import them.

## Main exports

| Import path | Exports | Purpose |
|-------------|---------|---------|
| `@trading-model/runtime-http/response-exception` | `sendResponse` | Typed responses |
| `@trading-model/runtime-http/logger` | `logger`, `createLogger`, `Logger`, `LogLevel` | Logger used by services |
| `@trading-model/runtime-http/api-route/mount-route` | `mountRoute`, `ApiRouteHandler` | Declarative route mounting |
| `@trading-model/runtime-http/http-client` | `HttpClient` | mTLS client with timeout and retry |
| `@trading-model/runtime-http/api-route/api-route` | `defineRoute`, `ApiRoute` | Route metadata |
| `@trading-model/runtime-http/bootstrap` | `createBootstrap` | Start / stop sequence of a service |
| `@trading-model/runtime-http/service-server-factory` | `createServiceServer`, `ServiceServerOptions` | HTTPS server with mTLS |
| `@trading-model/runtime-http/metrics-handler` | `metricsHandler` | Prometheus endpoint |
| `@trading-model/runtime-http/telemetry` | `startTelemetry`, `shutdownTelemetry` | Tracing |
| `@trading-model/runtime-http/readiness` | `createReadinessHandler`, `svidReadinessCheck` | Readiness probe |
| `@trading-model/runtime-http/spiffe` | `extractCanonicalServiceName`, `parseSpiffeId` | SPIFFE IDs of the platform ([ADR-0011](../adr/0011-spiffe-workload-identity.md)) |
| `@trading-model/runtime-http/config/tls-paths` | `TlsPaths`, `TlsEnvVarsSchema`, `buildTlsFromEnv` | SVID file paths |

## Health endpoints

`createServiceServer` mounts `GET /ping` (liveness and startup, `{"status":"ok"}`, no dependency check; `PING_PATH` in `src/shared/constants.ts`) and, when readiness checks are given, `GET /health/ready` (`{"status":"ok","checks":{…}}`, or 503 with `"status":"error"` when a check fails or exceeds `CHECK_TIMEOUT_MS` of `readiness.ts`, 2 s). Both are also served in plain HTTP on port 3001 (`HEALTH_PORT`), the only port the kubelet probes use ([ADR-0091](../adr/0091-plain-http-probe-listener.md)); probe timings are in the chart template `services.yaml`. `/metrics` (Prometheus) stays on the mTLS port.

## See also

[api-gateway.md](./api-gateway.md), [Error handling](../standards/error-handling.md).
