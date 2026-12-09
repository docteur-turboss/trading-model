# ADR-0095: Portfolio Loss Limit of 5 % a Year, Automatic Exit Before Real Capital

**Status:** Accepted
**Date:** 2026-12
**Related:** [ADR-0064](./0064-risk-and-execution-context-before-order-flow.md), [risk-limits-policy.md](../compliance/risk-limits-policy.md), issues #2194, #3780
**Verified by:** `services/risk-execution/tests/unit/risk-execution.pre-trade.spec.ts` (step 1 defaults), `services/risk-execution/tests/unit/risk-execution.kill-switch.spec.ts`, `services/risk-execution/tests/unit/risk-execution.accounting.spec.ts` (step 2: exit after the stop, 365-day budget)

## Context

The owner accepts at most 5 % of loss of the total capital per year, measured as the drawdown of the whole portfolio, as a hard limit. The policy of 2026-11-20 set a 10 % drawdown stop, a 20 % cumulative loss floor, and no automatic close (#2194, option C). Its unattended worst case was 20 % of the allocated capital. Owner decision on issue #3780 (2026-12-09): option B now, then C before any real capital.

## Decision

1. **Step 1, applied.** The defaults of `RiskLimits` are 1 % daily loss, 3 % drawdown stop, 5 % cumulative loss floor. The hard ceilings of `limits.ts` are unchanged.
2. **Step 2, before any real capital.** After a `drawdown` or `cumulative_loss` stop, risk-execution reduces the positions itself, with limit orders inside the price band. The hard ceilings drop to the step 1 values. Re-arming is refused while the losses of the last 365 days reach 5 %. This replaces #2194 (no automatic reduction) on this point.

## Consequences

- The kill switch engages more often (3 % instead of 10 %).
- Until step 2, the unattended worst case is 3 % plus the loss of the positions held (global exposure cap 10 %): 13 % if they lose all their value, about 5 % for a later fall of 20 %.
- After step 2, the system stays stopped for the year once 5 % is lost. The policy §3, §4.1 and §6 are rewritten, and the drill of §7 gains an automatic exit scenario.
- The global exposure cap stays at or below 10 % until a paper drill proves the automatic exit.
- Abandon criterion: if the paper drill of the automatic exit loses more than 0.5 % of the capital per stop at 2027-02-28, step 2 is dropped and the limit is held by exposure (global cap at most 6 %). If step 2 is not decided by 2027-01-15, no model is promoted.

## Alternatives Considered

- Keep 10 % / 20 % (option A): the owner's 5 % would not hold.
- Allocate 25 % of the total capital (option D): the return target on the allocated capital becomes out of reach.
