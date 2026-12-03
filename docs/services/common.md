# @trading-model/common — Residual Shared Code

Cross-cutting code with no owning domain: error codes, retry and backoff, SPIFFE identity parsing, TLS paths, DB connection config, log sanitisation and shared Zod schemas. What it held before the split now lives in the other packages ([ADR-0007](../adr/0007-common-package-split.md), [ADR-0016](../adr/0016-shared-contracts-ownership.md)); roles and build order: [AGENTS.md](../../AGENTS.md#build-order-dependency-chain).

## Dependency rule

Depends on `@trading-model/primitives`, `@trading-model/contracts` and `zod` only. Never import `runtime-http`, `persistence` or any higher package: `bun run deps:check` fails on it.

## Main exports

Subpath imports, one per entry of `exports` in `packages/common/package.json` (internal files such as `config/workload-identity` are reached through their facade):

| Import path | Exports | Purpose |
|-------------|---------|---------|
| `@trading-model/common/utils/errors` | `ErrorCode`, `AppError` (type), `createAppError`, `isAppError`, `normalizeError`, `configurationError` | One error shape with a discriminant code; each code in the [error code catalog](../reference/error-codes.md) |
| `@trading-model/common/config/services.types` | `ServiceInstanceName`, `ALL_SERVICE_NAMES`, `parseServiceName` | Re-export of `@trading-model/primitives/service-instance-name` |
| `@trading-model/common/config/tls-paths` | `TlsPaths`, `TlsEnvVarsSchema`, `buildTlsFromEnv`, `toSecureContextOptions` | `TLS_KEY_PATH` / `TLS_CERT_PATH` / `TLS_CA_PATH` (SPIRE SVID files) |
| `@trading-model/common/utils/spiffe` | `parseSpiffeId`, `isSpiffeId`, `extractCanonicalServiceName`, `normalizeServiceName` | SPIFFE IDs of the platform ([ADR-0011](../adr/0011-spiffe-spire-workload-identity.md)) |
| `@trading-model/common/utils/retry` | `retryWithBackoff`, `withTimeout`, `RetryOptions` | Retry loop on `backoff-config` (`computeExponentialBackoff[WithJitter]`) |
| `@trading-model/common/utils/run-cli` | `runCli` | Exit code and error handling of operator CLIs |

Also: `config/db-connection-config` (`createDbConfigFromEnv`), `utils/sleep`, `utils/sanitize` (`sanitizeForLog`: PEM blocks and secrets out of logs), `utils/safe-stringify`, `utils/anonymize-ip`, `utils/comma-separated`, `utils/timer-handle`, `shared/schemas/primitives.schema` (`PriceSchema`, `VolumeSchema`), `shared/schemas/market-data-schema`.

## Example

```typescript
import { ErrorCode, createAppError } from "@trading-model/common/utils/errors";
import { retryWithBackoff } from "@trading-model/common/utils/retry";
```

## See also

[primitives.md](./primitives.md), [contracts.md](./contracts.md), [Error handling](../standards/error-handling.md).
