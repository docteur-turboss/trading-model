# Documentation Index

Welcome to the **trading-model** documentation.

## Getting Started

| Guide | Description |
| ----- | ----------- |
| [Quick Start](getting-started/quickstart.md) | 10-minute hands-on tutorial |
| [Setup Guide](deployment/SETUP.md) | Full machine setup and prerequisites |

## Architecture

| Document | Description |
| -------- | ----------- |
| [System Overview](architecture/system-overview.md) | C4 diagrams: context, containers, Kubernetes, data flow |
| [Architecture Standards](standards/architecture-standards.md) | Monorepo structure, tech stack, service conventions, dependency graph |
| [Bounded Contexts](architecture/bounded-contexts.md) | DDD context map |
| [Databases](architecture/databases.md) | MySQL schemas, MongoDB collections, entity definitions |
| [ADR Index](adr/README.md) | Architecture decision records |

## Services & Packages

Per-service and per-package documentation: see the [services index](services/README.md) (all services, ports, purposes).

There is no frontend for now: the admin SPA was removed until a new one is specified ([ADR-0018](adr/0018-temporary-frontend-removal.md)). The platform is operated through the api-gateway API (via `edge-proxy`), Grafana and `kubectl` / `docker compose`.

## Deployment & Operations

| Section | Description |
| ------- | ----------- |
| [Deployment](deployment/README.md) | Docker, K8s, CI/CD, backup |
| [Operations](operations/README.md) | Runbooks, SLOs, incident response, on-call |
| [Standards](standards/README.md) | Code style, commit conventions, testing, PRs, architecture |
| [Troubleshooting](troubleshooting/README.md) | Common issues, diagnostics, recovery |
| [CI/CD](ci-cd/README.md) | Pipeline standards and workflows |

## Reference

[Implementation reference](reference/README.md): GA, neural network, training pipeline, table schemas, error codes.

## Cross-Cutting Concerns

| Section | Description |
| ------- | ----------- |
| [Security](security/README.md) | mTLS, token auth, vulnerability reporting |
| [Compliance](compliance/README.md) | GDPR, MiFID II, MAR, DORA documentation |
| [Contributing](contributing/README.md) | Contribution workflow, [release](contributing/release.md), adding services, documentation standards |
| [Examples](../examples/) | Executable API workflow scripts |

## Code Documentation

TypeDoc HTML is not versioned (ADR-0037): run `bun run build`, then `bun run docs:generate` to build it locally at `docs/architecture/code/index.html` (git-ignored).
