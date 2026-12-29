# ADR-0100: An Admin Interface for the Owner, Observation Plus Three Maintenance Actions

**Status:** Accepted
**Date:** 2026-12
**Supersedes:** [ADR-0018](./0018-temporary-frontend-removal.md)
**Related:** [ADR-0011](./0011-spiffe-workload-identity.md) (SPIFFE identity), [ADR-0027](./0027-audit-chain-verification-and-anchoring.md) (audit trail), [ADR-0029](./0029-orphan-subsystems-retired-and-reachability-gate.md) (reachability, `api:check`), [ADR-0059](./0059-scoped-api-keys-and-dlq-actor.md) (scoped API keys)
**Verified by:** nothing yet: this ADR is a decision. Each step issue (#5200 to #5240) adds its specs here.

## Context

The owner wants to observe the platform and run three maintenance actions from any device. The only user is the owner. [ADR-0018](./0018-temporary-frontend-removal.md) removed `admin-interface` and allows a frontend back only through an ADR that supersedes it, under four conditions (§4, answered below).

The routes already exist: `POST /v1/risk-execution/admin/kill-switch` and `.../admin/reduce` (scope `risk:admin`), `.../kill-switch/rearm` (scope `risk:rearm`). The scopes `read`, `audit:read`, `risk:admin`, `risk:rearm` exist in `services/api-gateway/src/shared/api-keys.ts`.

## Owner decision

Issue #5199, comment of docteur-turboss, 2026-12-29: "**1A 2A 3A 4A 5A 6A 7A**", with these precisions:

- 1: observation, plus stop, re-arm and reduce. Further actions need their own decision, outside this ADR.
- 3: the service is named `admin-interface`, not `admin-ui` (the name used by issues #5200 to #5240).
- 4: three separate keys: read, stop or reduce, re-arm. Never one key with every right.
- 5: a passkey for every action. Viewing needs only a signed-in session, without passkey, and the sign-in is logged.
- 6: 3D view read-only, in the same service, in a second phase.
- 7: the three actions exist only in Production. Training is read-only, live or replay.

## Decision

1. **Scope.** Observation (read-only) plus three actions: stop (kill switch), re-arm, reduce a position. No training action (no route exists; that is what broke the old UI).
2. **Access.** Public HTTPS behind Cloudflare Access, one allowed identity (the owner), any device. The home IP is not exposed (ingress domain, issue #1131; Cloudflare DNS-01).
3. **Shape.** A new service `admin-interface` serves the page and calls the api-gateway on the server side, through `edge-proxy`. It gets its own SPIFFE identity `admin-interface` in the gateway ACL (ADR-0011). The browser holds no API key. The gateway keeps proxying only `PUBLIC_ROUTES`.
4. **Server-side keys.** Three separate keys in a K8s Secret, never in the browser or the repo:
   - read: `read` + `audit:read`, used all the time;
   - `risk:admin`: stop and reduce;
   - `risk:rearm`: re-arm.

   The action keys are used only after the proof of identity of point 5. The gateway logs the key name as actor (`x-actor`), so it stays fixed per key; the real identity comes from the `admin-interface` log (point 5).
5. **Proof of identity.** Every action requires a passkey (WebAuthn) verified by `admin-interface`, on top of Cloudflare Access. Viewing needs only the session; the sign-in is logged. The audit-logger records: action, parameters (symbol, quantity), passkey identifier, Cloudflare Access identity (signed token), time, result. Never a secret, an API key or passkey content. Passkeys are stored in a MySQL table (migration and dedicated user).
6. **3D "engine view".** A read-only page of the same service, fed by the same `read` routes, with no action: the security surface does not change. Phase 2, after observation and the three actions.
7. **Modes.** Production and Training, never mixed: a banner and a colour per mode, no data or action crossing on one view. The three actions exist only in Production. Training is read-only, live or replay.

## ADR-0018 §4 conditions

1. **Every call reaches a real route.** The API client is generated from the OpenAPI of `bun run api:write` and checked by `bun run api:check`, with no known gap.
2. **Backend endpoints first.** The three action routes and the reads exist. Any other read the page needs gets its own change and contract test before the page uses it.
3. **No secret in the bundle.** The browser carries only the Cloudflare Access session and the passkey. Keys stay on the server (points 3 and 4).
4. **Deployed, kind-tested, E2E-covered.** The service joins the Helm chart and compose, the kind smoke test and the E2E stack, like the other services.

## Consequences

- ADR-0018 is superseded. A new workload to deploy, with its SPIFFE identity, its Secret and a passkey table.
- Stolen Cloudflare session alone cannot stop or reduce a position: the passkey is required.
- Dependence on Cloudflare for access.
- No code in this change: step issues #5200 to #5240 deliver it.
