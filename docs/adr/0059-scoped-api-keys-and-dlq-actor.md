# ADR-0059: Scoped API Keys, and the Key Name as Actor of DLQ Audit Events

**Status:** Accepted
**Date:** 2026-11
**Amended by:** [ADR-0073](./0073-message-bus-as-a-redis-streams-library.md) (issue #1241): the public dlq-service routes and the scope `dlq:write` are removed; `read` and `risk:admin` remain (a `dlq:write` left in `AUTH_TOKENS` was ignored with a startup warning for one release, now refused at startup, issue #2620) and the key name is still sent as `x-actor`. Dead letters are handled by the audit-logger operator CLI, which records its operator as `actor`.
**Amended (issue #2797):** scopes `audit:read` (audit-logger routes, no longer part of `read`) and `risk:rearm` (re-arm only; `risk:admin` keeps engage; the one-release `risk:admin` implication was removed, issue #3538).
**Amended (issue #3521):** a key name no longer accepts a dot (`first.last`), and the `dlq-cli` `<operator>` follows the same format.
**Related:** [ADR-0027](./0027-audit-chain-verification-and-anchoring.md) (the audit chain these events go into), ADR-0048 (deleted) (message-manager answers 202 once the message is journaled), [ADR-0016](./0016-shared-contracts-ownership.md) (`dlq-events.ts` and `http-headers.ts` in `@trading-model/contracts`), [ADR-0011](./0011-spiffe-workload-identity.md) (caller identity from the SVID), [ADR-0017](./0017-no-swallowed-errors.md), [ADR-0040](./0040-locked-resumable-migrations-and-expand-contract.md) (expand/contract over one release)
**Verified by:** `services/api-gateway/tests/unit/api-keys.spec.ts`, `services/audit-logger/tests/unit/dlq-cli.spec.ts`, `services/api-gateway/tests/unit/auth.spec.ts`, `services/api-gateway/tests/unit/router.spec.ts`, `services/api-gateway/tests/unit/proxy-header-sanitizer.spec.ts`, `services/api-gateway/tests/integration/routes.integration.spec.ts`, `tests/alerts/alerting.test.yml`

## Context

Every gateway key could do everything, destructive writes included, and audit events did not say who acted (issue #729, RD 2017/565 art. 72).

## Decision

1. **Named keys with scopes.** An entry of `AUTH_TOKENS` is `name:scope1+scope2:secret`. The secret is what follows the last `:`, so it must not contain `:`; the name matches `op-[0-9]{2,4}` (same as `<operator>` of the CLIs) or `svc-[a-z0-9-]{1,32}` (amendment issue #4849). Scopes: `read` (every `GET` route of `PUBLIC_ROUTES`) and `risk:admin` (`POST /risk-execution/admin/kill-switch` and `/rearm`, amendment issue #2131: the key name is the kill switch actor). The scope a route needs comes from its method (`requiredScope`, `services/api-gateway/src/shared/api-keys.ts`): no second table. A key without the scope gets **403** before the route is resolved. A malformed entry stops the gateway at startup (the error names the key, never the secret).
2. **Old format removed.** An entry without `:` (a bare secret) is a configuration error: the gateway refuses to start, with a message that never quotes the secret. Rewrite old keys as `name:scopes:secret` (`scripts/rotate-secrets.sh` writes the new format).
3. **Actor header.** The gateway drops any `x-actor` the client sends and sets `x-actor: <key name>` on what it proxies; never the secret nor its digest. No header when no key matched (non-strict dev mode with an empty `AUTH_TOKENS`).

## Alternatives considered

- One shared key with its digest logged: no least privilege.
- `read` only for old keys (B2): operators would get 403 on upgrade.

## Consequences

- A read-only key (`grafana:read:…`) cannot call a write route. Dead letters are replayed by the audit-logger operator CLI, which records its operator as `actor` in the audit chain.
- Key names reach the audit trail: they must be pseudonyms (e.g. `op-01`), with the mapping to a person kept outside the system: erasing an operator destroys that mapping row and never touches the chain.
