# Architecture Standards

## How

The project is a monorepo with **bun workspaces**: shared libraries in `packages/` (`@trading-model/*`), microservices in `services/`. Package and service list: [AGENTS.md](../../AGENTS.md#monorepo-layout).

> **See also:** [System Overview (C4, K8s deployment, market data flow)](../architecture/system-overview.md), [Bounded Contexts](../architecture/bounded-contexts.md) for DDD context maps, and [Database Schemas](../architecture/databases.md) for table definitions and entity types.

### Technology Stack

| Layer        | Technology                                           |
| ------------ | ---------------------------------------------------- |
| Runtime      | Bun 1.x (install, build); Node.js 26 (service images) |
| Language     | TypeScript (ES2020; module: node16 or commonjs)      |
| API          | Express.js                                           |
| Database     | MongoDB (audit-logger), MySQL (financial-scraper), SQLite (SPIRE datastore, ADR-0065), Redis (message bus journal and dead streams) |
| Validation   | Zod                                                  |
| Scheduling   | node-cron                                            |
| Formatting, linting | Biome                                    |

Layer boundaries (`application/` never imports `adapters/` or `infrastructure/`, except `index.ts`, `server.ts`, `telemetry.ts`; `domain/` imports neither `adapters/`, `infrastructure/`, `application/`, `config/` nor `express`, `ioredis`, `mongodb`, `mysql2`, `prom-client`: metrics reach `domain/` through an injected port, while a direct `config/metrics` import stays tolerated in `application/`) and the absence of runtime import cycles are enforced by `bun run arch:check`, ratcheted on `scripts/architecture-baseline.json` ([ADR-0015](../adr/0015-hexagonal-layering-completion.md)).

## Dependency Graph

The graph is not kept by hand: each `package.json` is the source. `bun run deps:check` verifies that `@trading-model/*` imports match the manifests (ADR-0016), `bun run arch:check` rejects runtime import cycles and layer violations (an `adapters/` file importing `config/`, `config/metrics` excepted, is one), and the build order is in [AGENTS.md](../../AGENTS.md#build-order-dependency-chain).

> **Dependency direction:** `primitives` and `contracts` never import `runtime-http` or a higher package. The concrete logger lives in `runtime-http`, which fills the `LoggerPort` registry of `@trading-model/contracts/logger-registry` at import time.

Services and their `@trading-model/*` dependencies (the `dependencies` of each `package.json`, checked by `bun run deps:check`; the trader-trainer directory is the package `trader-trainer`):

| Service | Dependencies |
| --- | --- |
| api-gateway | contracts, runtime-http, primitives |
| audit-logger | messaging-client, contracts, runtime-http, persistence, primitives |
| model-evaluator | messaging-client, contracts, runtime-http, model-runtime, persistence, primitives |
| risk-execution | messaging-client, contracts, runtime-http, model-runtime, persistence, primitives |
| decision-consumer | messaging-client, contracts, runtime-http, model-runtime, persistence, primitives |
| financial-scraper | contracts, runtime-http, primitives |
| trader-trainer | messaging-client, contracts, runtime-http, model-runtime, persistence, primitives |

## Workload Identity & Security Model

- All service-to-service HTTP communication uses **HTTPS with mutual TLS** (mTLS); database clients use TLS and verify the server name (MySQL issue #767, MongoDB `requireTLS` ADR-0060 / ADR-0067, Redis ADR-0047: `REDIS_TLS_MODE=required`).
- Workload identity is provided by **SPIFFE/SPIRE** (ADR-0011): each workload is
  attested and issued short-lived X.509-SVIDs (with a `spiffe://` URI SAN),
  consumed via `spiffe-helper` sidecars.
- No service trusts another without explicit certificate/bundle validation.

## Service Conventions

### HTTPS Server with mTLS

Each service exposes an HTTPS server with mTLS enabled. The internal container port is always **3000**; host ports are in `docker-compose.yml`.

### Service Structure

Services follow a hexagonal architecture (ADR-0010): business logic is isolated in `domain/` + `application/`, driven by `adapters/` (controllers, routes) and backed by `infrastructure/` (Redis, Mongo, HTTP clients). All services use this layout; no legacy module layout (`core/`, `messaging/`, `persistence/`, `controllers/` …) remains (ADR-0015).

```
services/<name>/
├── src/
│   ├── application/        # Startup (index.ts, server.ts) + use-case orchestration over ports
│   ├── domain/             # Entities, domain services, ports (interfaces)
│   ├── adapters/           # Driven/driving adapters (HTTP controllers, routes, clients)
│   │   ├── inbound/        # Express controllers, route definitions
│   │   └── outbound/       # HTTP/WS clients to other services
│   ├── infrastructure/     # External integrations (Redis, MongoDB, HTTP), config/env.ts
│   ├── config/             # container.ts (composition root), metrics, service clients
│   └── shared/             # Shared types, constants, utils
├── tests/
│   ├── unit/
│   ├── integration/
│   ├── fixtures/
│   └── helpers/
├── package.json
├── tsconfig.json
└── jest.config.js
```

### Composition Root vs. Startup (ADR-0015)

Two distinct responsibilities, two places:

| Responsibility | Where | Examples |
| -------------- | ----- | -------- |
| **Dependency wiring**: instantiate adapters and bind them to ports, build use cases | `src/config/container.ts` only | `createDecisionTick({...})`, repositories, publishers, Prometheus hooks |
| **Startup**: run the process | `src/application/index.ts` and `src/application/server.ts` only | `createBootstrap`, mounting routes, bus subscriptions, opening/closing connections and loops |

Rules:

- `index.ts` and `server.ts` are the **only** files of `application/` allowed to touch adapters/infrastructure, and only for startup concerns. They obtain their collaborators from `config/container.ts` and never `new` an adapter themselves.
- Every other file of `application/` depends on ports only.
- **Ports**: type `XxxPort` (never an `I` prefix), file `xxx.port.ts` (never `-port.ts` / `.ports.ts`), located in `domain/ports/` (several ports of one concern may share a file; a small service may use a single `domain/ports.ts`). MySQL schemas: `xxx.schema.ts`.
- Containers take environment values **as parameters** (`createCollector(ENV)`, `createScrapeScheduler(settings, store)`) rather than importing `ENV`, so they can be imported by tests without environment validation.

Real examples: [`index.ts`](../../services/decision-consumer/src/application/index.ts), [`server.ts`](../../services/decision-consumer/src/application/server.ts), [`container.ts`](../../services/decision-consumer/src/config/container.ts).

## Package Conventions

Each package declares its entry points by sub-path in the `exports` field of its `package.json`.

## Adding a New Service

See [How to Add a New Service](../contributing/adding-a-service.md) for a step-by-step guide with directory layout, entry point, Dockerfile, and registration instructions.

## Known Technical Debt

1. **Legacy path alias**: the `api-gateway` and `financial-scraper` tsconfigs still define a `config/*` `paths` alias that should be replaced with `node16` resolution.
2. **Transitional re-export shims**: Some refactor-introduced barrel files (`export * from`) preserve old import paths while modules move to the new architectural layers. The `common` split (ADR-0007) and its removal (ADR-0074) used **hard migration**: no re-export shims.
