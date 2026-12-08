# @trading-model/runtime-http — HTTP Platform

Express middleware (mTLS identity and authorization, correlation id, ACL), response helpers, the outbound `HttpClient` and the concrete logging pipeline.

## Dependency rule

Depends on `primitives`, `contracts` (+ `axios`, `express`, `zod`, `prom-client`, `helmet`, OpenTelemetry API and SDK). `model-runtime` and the services depend on it, so it must not import them.

## Main exports

| Import path | Exports | Purpose |
|-------------|---------|---------|
| `@trading-model/runtime-http/response-exception` | `ResponseException`, `sendResponse` | Typed error responses |
| `@trading-model/runtime-http/logger` | `logger`, `createLogger`, `Logger`, `LogLevel` | Logger used by services |
| `@trading-model/runtime-http/api-route/mount-route` | `mountRoute`, `ApiRouteHandler` | Declarative route mounting |
| `@trading-model/runtime-http/http-client` | `HttpClient` | mTLS client with retry and circuit breaker |
| `@trading-model/runtime-http/api-route/api-route` | `defineRoute`, `ApiRoute` | Route metadata |
| `@trading-model/runtime-http/bootstrap` | `createBootstrap` | Start / stop sequence of a service |
| `@trading-model/runtime-http/service-server-factory` | `createServiceServer`, `ServiceServerOptions` | HTTPS server with mTLS |
| `@trading-model/runtime-http/metrics-handler` | `createMetricsHandler`, `metricsHandler` | Prometheus endpoint |
| `@trading-model/runtime-http/telemetry` | `startTelemetry`, `shutdownTelemetry` | Tracing |
| `@trading-model/runtime-http/readiness` | `createReadinessHandler`, `svidReadinessCheck` | Readiness probe |
| `@trading-model/runtime-http/leadership` | `Leadership`, `SOLE_INSTANCE_LEASE` | Runs a job only while this pod holds the lease ([ADR-0057](../adr/0057-collector-handover-through-a-lease.md), [ADR-0058](../adr/0058-trainer-handover-through-a-lease.md)) |
| `@trading-model/runtime-http/kubernetes-lease` | `KubernetesLease`, `kubernetesLeaseApi` | Lease on a Kubernetes `Lease` |
| `@trading-model/runtime-http/spiffe` | `extractCanonicalServiceName`, `parseSpiffeId` | SPIFFE IDs of the platform ([ADR-0011](../adr/0011-spiffe-spire-workload-identity.md)) |
| `@trading-model/runtime-http/config/tls-paths` | `TlsPaths`, `TlsEnvVarsSchema`, `buildTlsFromEnv` | SPIRE SVID file paths |

## Example

```typescript
import { logger } from "@trading-model/runtime-http/logger";
import { sendResponse } from "@trading-model/runtime-http/response-exception";
```

## See also

[Health endpoints](../standards/health-endpoints.md), [api-gateway.md](./api-gateway.md), [Error handling](../standards/error-handling.md).
