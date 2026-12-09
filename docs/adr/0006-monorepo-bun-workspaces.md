# ADR-0006: Monorepo Structure with bun Workspaces

**Status:** Accepted
**Date:** 2026-06
**Verified by:** `bun run deps:check`, `bun run build:ts`

## Context

Shared libraries and microservices must be developed, tested and deployed together: shared types, one toolchain, atomic cross-workspace commits, no package publishing for local development.

## Decision

Use a **monorepo** managed by **bun workspaces** with the following structure:

```
trading-model/
├── packages/     # Shared libraries (@trading-model/*)
├── services/     # Independently deployable microservices
├── docs/         # Centralized documentation
├── scripts/      # Build/deploy utilities
├── deploy/       # nginx configs, K8s manifests
├── observability/ # Prometheus, Grafana, OTEL configs
├── tests/        # Contract + E2E tests
└── .github/      # CI/CD workflows
```

## Alternatives Considered

| Alternative                             | Reason for Rejection                                                               |
| --------------------------------------- | ---------------------------------------------------------------------------------- |
| Multi-repo (separate repos per service) | Coordination overhead; no atomic cross-repo changes; harder shared type management |
| Lerna                                   | Additional tooling; bun workspaces now support all needed features                 |
| pnpm workspaces                         | Faster installs but adds toolchain complexity; team familiar with bun              |
| Bazel                                   | Overkill for this project size; steep learning curve                               |

## Consequences

- Build order matters: packages build before services.
- Root `node_modules` grows with all dependencies, and large refactors share one Git history.
- A workspace name can differ from its directory name in `bun run --filter`.

### Mitigations

- Build scripts enforce package dependency order
- Weekly `bun audit` and Dependabot for dependency updates
- `commitlint` enforces structured commit messages with scopes
- `AGENTS.md` documents workspace quirks (naming, build order)
