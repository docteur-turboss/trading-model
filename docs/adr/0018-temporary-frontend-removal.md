# ADR-0018: Temporary Removal of the Admin Frontend (`admin-interface`)

**Status:** Accepted
**Date:** 2026-10
**Related:** [ADR-0011](./0011-spiffe-spire-workload-identity.md), [ADR-0012](./0012-dead-code-removal-and-entrypoint-fix.md), [API Gateway OpenAPI](../services/openapi/README.md)
**Verified by:** `bun run api:check`

## Context

The `admin-interface` SPA did not work: **none of its 24 API calls reached a route** (wrong path prefixes, or endpoints no service exposes: jobs, workers, cache administration, discovery config, training control), while its tests mocked the API client. It still cost a separate toolchain, an image and deployment, a public ingress, and an admin token readable in the bundle (`VITE_ADMIN_TOKEN`). Fixing it was product work with no user.

Its nginx was also the only external entry point to the gateway, which accepts only SPIFFE mTLS clients ([ADR-0011](./0011-spiffe-spire-workload-identity.md)), and it never reloaded its SVID.

## Decision

1. **Remove `admin-interface` from the repository**, without replacing the UI. The platform is operated through the api-gateway HTTP API (documented in [`api-gateway.yaml`](../services/openapi/api-gateway.yaml)), Grafana/Prometheus/Jaeger for observability, and `kubectl` / `docker compose` for operations.
2. **Keep the gateway entry point as a separate `edge-proxy`.** It is the official nginx image (pinned by digest) with one config, `deploy/helm/trading-model/files/edge-proxy/default.conf`, shared by compose (mounted file) and K8s (ConfigMap of the Helm chart). It serves `/ping`, `/health/ready` and `/v1/*` → api-gateway, nothing else. It has its own SPIFFE identity `edge-proxy`, which replaces `admin-interface` in the gateway ACL and in `PLATFORM_SERVICES`. It runs non-root on a read-only filesystem and reads its SVID on each handshake (a variable in the certificate path), so rotation works. Compose publishes it on host port `EDGE_PORT` (8449). In K8s the public API Ingress (`api.` host, TLS at the controller) points at it, and the kind smoke test reaches it through `port-forward`.
3. **Remove everything that existed only for the UI:**
   - the workspace `services/admin-interface/` and its root scripts (`build:admin`, `dev:admin`, `test:admin`, `lint:admin`, its step in `build:ts`);
   - the image `ghcr.io/trading-model/admin-interface`: its Dockerfile, its build in `ci.yml` and `release.yml`, its tag in the overlays and `deploy.yml`, its digest pinning, its Dependabot entry;
   - the public `admin-interface-ingress` (`admin.` host), the `VITE_*` variables and the `ADMIN_TOKEN` key of the K8s secrets (the gateway reads `AUTH_TOKENS`);
   - the `ServiceInstanceName.AdminInterface` enum member;
   - the gateway's own `POST /telemetry` route (web-vitals and ErrorBoundary reports), whose only producer was the SPA;
   - the frontend checks of the tooling: check 5 (frontend telemetry) of `observability-gate.mjs`, the consumer check of `api-contract.mjs` and its `adminInterface` known gaps, the TypeDoc entry in `generate-docs.mjs`, the `release.mjs` entry. The `admin-interface` commit scope stays allowed so that history and a later reintroduction keep a valid scope.
4. **The removal is temporary.** The code stays available in Git history (last version at commit `73e9f877`: `git show 73e9f877:services/admin-interface/README.md`) for reference, but **a new frontend is not a revert**. It comes back through a new ADR that supersedes this one, under these conditions:
   - every call it makes reaches a real route: its API client is generated from `docs/services/openapi/api-gateway.yaml` or checked by `bun run api:check` with **no** known gap;
   - the backend endpoints it needs exist first (each one is its own change, with its contract test);
   - no secret in the bundle: an operator signs in, and the SPA does not carry a shared token;
   - it is deployed, smoke-tested on kind (`tests/k8s/run-kind.sh`) and covered by the E2E stack like the other services.

## Consequences

- No graphical console: data is read through the gateway API (`curl` with an API token) or in the databases, and training is only visible through its metrics and logs.
- The public API Ingress goes through the gateway, so auth and rate limiting apply; the rate limit is per API client, since every external request arrives from the proxy's address.
- `edge-proxy` is a workload to deploy, scale (HPA 2–5) and register in SPIRE.
- The api-gateway keeps its public HTTP API (`AUTH_TOKENS` / `x-api-key`), which is what scripts and a later frontend use.
- Earlier ADRs that mention `admin-interface` (ADR-0007, ADR-0012, ADR-0016) are left unchanged: they describe the state at the time.
