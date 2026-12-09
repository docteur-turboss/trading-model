# ADR-0010: Clean Architecture Migration for message-manager core/

**Status:** Implemented
**Date:** 2026-06
**Verified by:** manual review 2026-10-22 (hexagonal migration completed under ADR-0015; no automated layering check yet)

> **Outcome (2026-10-22, closed):** the hexagonal layout was generalised to every backend service ([Architecture Standards](../standards/architecture-standards.md)); details in [ADR-0015](./0015-hexagonal-layering-completion.md). message-manager itself was later removed by [ADR-0073](./0073-message-bus-as-a-redis-streams-library.md). Phase-by-phase outcomes: `git show d6dd89526:docs/adr/0010-clean-architecture-migration.md`.

## Context

The core of the former `message-manager` service imported Redis, MongoDB, filesystem and env code directly: domain logic was not testable or replaceable apart from infrastructure.

## Decision

Refactor `messaging/core/` into a proper ports-and-adapters (hexagonal) architecture: a pure `domain/` with no infrastructure dependency, an `application/` layer of ports and orchestration services, adapters implementing the ports, and a composition root in `config/container.ts` wiring ports to adapters. Migration in four phases: extract ports, move infrastructure to adapters, split the domain, wire the container.

## Alternatives Considered

| Alternative            | Reason for Rejection                                                       |
| ---------------------- | -------------------------------------------------------------------------- |
| Keep current structure | Tech debt accumulates. Every config change requires touching "domain" code |
| Full rewrite           | Too risky. Incremental migration preserves existing test coverage          |
