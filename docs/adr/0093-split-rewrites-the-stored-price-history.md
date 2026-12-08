# ADR-0093: A Split Rewrites the Whole Stored Price History of the Asset

**Status:** Accepted
**Date:** 2026-12
**Amends:** [ADR-0080](./0080-daily-prices-from-twelve-data-free-tier.md) (decision 3), [ADR-0083](./0083-daily-bars-from-signals-for-registry-assets.md) (decision 6)
**Related:** [ADR-0030](./0030-mt4-point-in-time-features-and-success-criteria.md) (point-in-time reads), issue #3351
**Verified by:** `services/financial-scraper/tests/unit/application/signal-collector.spec.ts`

## Context

Twelve Data only serves split-adjusted prices (ADR-0080) and the daily collection rewrites the last 10 sessions: after a split, older sessions kept the old scale. One scale and the exact values known at a past date cannot both be had. Owner decision on issue #3351 (2026-12-03, option 1).

## Decision

1. For a `restated` source with a `history` request, a received `close` more than 5 % away from the stored `close` of the same session is a split. When closes are stored and none of the received sessions is among them, a split cannot be ruled out: the history is read again the same way.
2. The collector then reads `history` again from the oldest stored session to the first received one (pages share their bounds), spaced by `maxRequestsPerMinute`, and stores those pages and the window in one statement. A failed request, or a reread without one of the stored sessions, stores nothing: the next tick reads the history again (the split is still seen, or, once the window has slid past the stored sessions, none of them is received).
3. Guarantee: the stored series has one scale, that of the last detected split. A read at a past date is **not** point-in-time on the absolute price level (the network inputs are scale-invariant).

## Consequences

- About 3 more requests per asset and split for 5 years of history, within 8 a minute and 800 a day; they are not counted in the `signal-backfill` quota file. The same cost applies after an interruption of more than 10 sessions, split or not.
- Not detected: a ratio within 5 %; a series already mixed before this decision; a `signal-backfill` run after a split whose window includes the last stored sessions. Remedy: `signal-backfill` from the oldest stored session (the same command run again in the same pod resumes after its last stored page).
- A stored session the source no longer returns blocks the updates of that asset after a split or such an interruption (`invalid_payload`, the error names the sessions) until someone intervenes.

## Alternatives Considered

- Serve only the bars after the break: the asset loses its history for months.
- Keep dated versions of each value: schema and read changes, no gain for scale-invariant inputs.
- Multiply the stored history by the observed ratio: stores our values, not the source's.
