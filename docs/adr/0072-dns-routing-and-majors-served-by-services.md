# ADR-0072: Route on Service DNS Names, Majors Served by the Services, Retire discovery-server

**Status:** Accepted
**Date:** 2026-11
**Supersedes:** ADR-0023 (deleted), ADR-0045 (deleted), ADR-0071 (deleted), all by ADR-0072
**Related:** ADR-0046 (deleted) (step 2), [ADR-0040](./0040-locked-resumable-migrations-and-expand-contract.md) (expand/contract), [ADR-0021](./0021-http-api-schemas-and-generated-openapi.md) (route registries), [ADR-0029](./0029-orphan-subsystems-retired-and-reachability-gate.md), issues #1202, #1208, #1112, #1156
**Verified by:** `services/api-gateway/tests/unit/router.spec.ts`, `services/api-gateway/tests/unit/public-routes.spec.ts`, `packages/messaging-client/tests/unit/create-service-address-manager.spec.ts`, `packages/runtime-http/tests/unit/adapters/inbound/api-route.spec.ts`, `bun run api:check`

## Decision

1. **Address = DNS name.** The gateway and the services call `https://<service-name>:3000` (`serviceUrl`, `packages/runtime-http/src/http-client.ts`); the platform resolver answers, and a name that does not resolve fails the call (503 at the gateway). No registry is asked, no instance is picked: kube-proxy and compose DNS spread the connections over ready pods; calls follow their keep-alive connection (`keepAlive: true`, `packages/runtime-http/src/http-utils.ts`), so the spread is per connection, not per call (issue #724). The gateway keeps no response cache and no IP allowlist (removed with issue #3905: the NetworkPolicies and the SVID check of the callee already bound where a call goes). The address manager, its instance cache, health checker and circuit breaker are gone, and so is the shared HTTP client's breaker.
2. **Majors are served by the services.** A public route's registry entry carries its major as the first segment of its path (`v2` for the scraper's candles route). A service mounts one route per major it supports and answers 404 to the others. The gateway's `PUBLIC_ROUTES` lists the public routes per major (`GET /v2/financial-scraper/candles/symbols/:symbol`); a major not listed answers 404 before any proxying. The OpenAPI follows from `PUBLIC_ROUTES` (`bun run api:write`). `APP_VERSION` no longer sets the gateway prefix.
3. **Deprecation window.** When a service ships major N+1 of a route, major N stays in its registry and in `PUBLIC_ROUTES` for one more release, then is removed.
4. **Service-to-service routes are not versioned.** They are internal, called by code released with the target, and guarded by the contract tests (`bun run test:contract`).
5. **Readiness** of the gateway no longer depends on the registry (SVID only).

## Consequences

- No more 404 on healthy services when Redis restarts; the gateway's routing has no stateful dependency.
- Two majors of a service can run side by side in the same pods, which neither the registry nor a single Service name allowed.
- A major bump is a code change (registry paths, `PUBLIC_ROUTES`, OpenAPI), reviewed like any other; forgetting the old major's removal leaves a route the deprecation window says to delete.
- Callers lose per-instance circuit breaking; the platform only routes new connections to ready pods, and the HTTP client's breaker still fails fast on a failing service.
- The `redis-last` rollout order of `release.sh` protects the bus journal.

## Alternatives Considered

| Alternative | Reason for Rejection |
| --- | --- |
| Keep discovery-server (ADR-0046 step 2 refused) | Duplicates readiness and caused the 404s of #1112 and #1156 (owner, #1202) |
| Major in a static gateway table | One major per service at a time; frequent majors expected (owner, #1208) |
| Major in the Service name (`<svc>-v3`) | Renames Services, NetworkPolicies, SPIFFE IDs and certificates for each major |
| Ignore the major | Loses "a requested major is a served major" |
| Remove discovery-server in one release | N-1 gateways would answer 404 during the rollout (ADR-0040) |
