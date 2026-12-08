# ADR-0013: Removal of Configuration-Gated Dead Code Missed by Import Reachability (address-manager Discovery WebSocket Client)

**Status:** Accepted
**Date:** 2026-10
**Related:** [ADR-0012](./0012-dead-code-removal-and-entrypoint-fix.md) (reachability analysis whose limitation this ADR addresses, and which removed the matching discovery WebSocket **server**), [ADR-0010](./0010-clean-architecture-migration.md) (layering conventions relied on by the removal)
**Verified by:** `bun run reach:check`, `bun run config:check`

## Context

[ADR-0012](./0012-dead-code-removal-and-entrypoint-fix.md) analyses the **import graph**. Code that is imported but never activated, because no deployment sets the configuration value that enables it, looks reachable. One such residue was found: the discovery WebSocket client of `address-manager`, gated behind `WS_URL`, which no `.env.example`, compose file or K8s manifest set, and whose server ADR-0012 had already removed.

## Decision

**Remove** the discovery WebSocket client subsystem from `@trading-model/address-manager` and its now-unused WebSocket plumbing in `@trading-model/common` and `@trading-model/validation`. This is consistent with the "WSS transport" reintroduction condition already established by ADR-0012: such transports should only be reintroduced if a real need for **server-initiated push** emerges.

The removed files (WS client, factory, auth-failure handler, connection, the `common/ws` base and reconnector, the `DiscoveryWsMessageType` types) and their tests are listed in `git show d6dd89526:docs/adr/0013-config-gated-dead-code-removal.md`. The edits only removed the `wsClient` / `wsUrl` / `WS_URL` / `WS_SUBSCRIBED_SERVICES` plumbing, with no behavioural change to the HTTP code paths, and the `ws` dependency.

## Alternatives Considered

| Alternative | Reason for Rejection |
| ----------- | -------------------- |
| Keep the WS client behind the `WS_URL` flag | This is precisely what let it rot unobserved: a flag that is never set in any deployment means no runtime consumer, no signal when dependencies or protocols change, and a permanently untested path carried with full tests and docs |
| Actually wire the client (set `WS_URL` in deployments) | No concrete requirement for server-initiated push exists, and the counterpart discovery WS **server** was removed by ADR-0012 — a wired client would have no peer |
| Mark the subsystem with `@dead` annotations or coverage-only exclusion | Keeps the maintenance and cognitive load; the point of the removal is to shrink the surface, not to label it |
| Leave it and rely on the ADR-0012 import analysis to catch it later | The import analysis cannot see config-gated code by construction; it reported the package clean, which is exactly the false negative this ADR corrects |

## Consequences

- Reintroducing the client requires a rewrite; Git history is the recovery path.

## Conditions for Reintroduction

The discovery WebSocket client may be reintroduced only when **both**:

1. the ADR-0012 **"WSS transport"** condition holds — a concrete requirement for server-initiated push / real-time updates arrives (e.g. streaming subscriptions with sub-second latency) and polling/webhook proves insufficient; **and**
2. a discovery WebSocket **server** is reintroduced on the other side (removed by ADR-0012), and `WS_URL` (with `WS_SUBSCRIBED_SERVICES`) is explicitly configured in `.env.example`, `docker-compose.yml`, and the k8s manifests.

Any reintroduction must wire the client into a **runtime entrypoint** and be covered by the reachability analysis without appearing as dead code — and the new configuration flags must be **value-reachable** in at least one real deployment profile.

## Recommendation: Value-Aware Detection in CI

The ADR-0012 reachability gate operates on the **import graph** and cannot detect code that is imported but never activated. A **value-aware** check should complement it: every configuration flag read by the code must be defined in at least one deployment profile or acknowledged as intentionally optional.

> **Implemented (2026-10-31, [ADR-0029](./0029-orphan-subsystems-retired-and-reachability-gate.md)):** `bun run config:check` is this guard; its checks are listed in ADR-0029 §5.
