# ADR-0017: No Swallowed Errors — Lint Rule, GritQL Plugin and Review Criterion

**Status:** Accepted
**Date:** 2026-10
**Related:** [Error Handling Standards](../standards/error-handling.md)
**Verified by:** `bun run lint` (runs the GritQL plugin biome-plugins/no-swallowed-errors.grit)

## Context

An audit showed error swallowing to be a habit across all layers: empty handlers and fallbacks returned without log or rethrow, so a failed subscription looked like success and a Redis outage like an empty queue. `noFloatingPromises` is satisfied by `.catch(() => {})` and `void`, and `noEmptyBlockStatements` alone misses `() => undefined`, `catch { return null; }` and comment-only handlers.

## Decision

1. **Enable `suspicious/noEmptyBlockStatements`** in `biome.json` (off under `**/tests/**`). Intentional no-op stubs (null objects, noop loggers/metrics) carry an `// Intentional no-op.` comment.
2. **Add the GritQL plugin `biome-plugins/no-swallowed-errors.grit`** (scoped to `**/src/**`). It reports any `try/catch` body, `.catch(handler)` or `.then(_, handler)` arrow/function handler that contains neither a `throw` nor a call. Legitimate conversions are suppressed in place with `// biome-ignore lint/plugin: <reason>`, so each exception is reviewed and greppable.
3. **Make it a design rule and a review criterion**: [Error Handling Standards](../standards/error-handling.md) forbids turning an infrastructure failure into a domain value indistinguishable from a normal result, and requires best-effort paths to log. The [review checklist](../contributing/workflow.md#8-review) and the PR template list it explicitly.
4. **Fix the existing occurrences** listed in the context, in the same change:
   - subscription failures propagate (the service fails to start); unsubscription stays best-effort on shutdown but logs;
   - Redis queue errors are logged, and re-queue callers count the pushes actually accepted;
   - circuit state is awaited before `isOpen()`, and a store outage is logged and falls back to local state;
   - a mismatched genome throws;
   - `findAllServices` throws `ServiceUnreachableError`, and cache/version/rate-limiter/disconnect/unregister failures are logged.

## Consequences

- The plugin is syntactic: a handler that calls *anything* passes. Review remains necessary.
- Each new `biome-ignore lint/plugin` suppression must justify itself in review.
- `void promise()` fire-and-forget stays allowed (`noVoid: "off"`): an unhandled rejection reaches the process-level handler (`signal-handler`), so it is loud, not silent.
