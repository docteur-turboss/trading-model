# @trading-model/common — Shared Infrastructure Package (Residual)

Residual shared package: configuration, cross-cutting utilities and shared Zod schemas that have no owning domain ([ADR-0007](../adr/0007-common-package-split.md)).

## Dependency rule

Its only internal dependencies are `@trading-model/primitives` and `@trading-model/contracts` (plus `zod`). Never import `http` or `crypto`.

## Package Map Post-Split

The monorepo has shared packages under the `@trading-model/*` scope. Build order is topological (base → derived); there are **no cyclic dependencies**. `primitives` and `contracts` are the foundations and must never import higher-layer packages such as `http`.

Roles and build order: [AGENTS.md](../../AGENTS.md#build-order-dependency-chain). Dependencies of each package: its `package.json`, checked by `bun run deps:check` (ADR-0016); graph in [Architecture Standards](../standards/architecture-standards.md).

## Import paths

| Import path | Role |
|-------------|------|
| `@trading-model/common/config/db-connection-config` | `createDbConfigFromEnv()` from `DB_*` |
| `@trading-model/common/config/services.types` | Re-export of the service names owned by `primitives` |
| `@trading-model/common/config/tls-paths` | `TlsPaths`, `TlsEnvVarsSchema`, `buildTlsFromEnv`, `toSecureContextOptions` |
| `@trading-model/common/utils/errors` | `AppError`, `ErrorCode`, `normalizeError`; see the [error code catalog](../reference/error-codes.md) |
| `@trading-model/common/utils/retry` | `retryWithBackoff`, `withTimeout` |
| `@trading-model/common/utils/backoff-config` | `computeExponentialBackoff` |
| `@trading-model/common/utils/sleep` | `sleep` |
| `@trading-model/common/utils/spiffe` | SPIFFE ID parsing (ADR-0011) |
| `@trading-model/common/utils/sanitize` | `sanitizeForLog`: strips PEM blocks and secrets |
| `@trading-model/common/utils/safe-stringify` | Cycle-safe JSON stringification |
| `@trading-model/common/utils/anonymize-ip` | IP anonymization |
| `@trading-model/common/utils/comma-separated` | Comma-separated env values |
| `@trading-model/common/utils/timer-handle` | `TimerHandle` |
| `@trading-model/common/utils/run-cli` | `runCli`: CLI entry point wrapper |
| `@trading-model/common/shared/schemas/primitives.schema` | `PriceSchema`, `VolumeSchema` |
| `@trading-model/common/shared/schemas/market-data-schema` | Shared market data shapes |
