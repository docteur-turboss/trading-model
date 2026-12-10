# ADR-0096: Stop and 1:2 Target Sized on Risk, Simulator First

**Status:** Deprecated
**Date:** 2026-12
**Related:** [ADR-0039](./0039-configuration-feature-flags.md), [ADR-0066](./0066-simulated-fills-at-next-bar-open-with-execution-costs.md), [ADR-0069](./0069-model-admission-verdict-on-the-test-segment.md), [ADR-0095](./0095-portfolio-loss-limit-five-percent.md), issue #3781
**Verified by:** walk-forward of 2026-12-10 in [ADR-0030](./0030-mt4-point-in-time-features-and-success-criteria.md) (issue #3853): test Sharpe −6.10 with the rule, −5.49 without
**Retired:** 2026-12-10 (issue #3853). Critère ADR-0096 : non atteint. `FEATURE_BRACKET_EXITS` and its code are removed (revert of #3811).

## Context

The owner wants a 1:2 risk/reward ratio per position, and a size such that the sum of possible losses stays under the portfolio limit. Today positions are sized in notional (10 % of capital) and closed by the network: the code has no stop, no target and no risk-based size. Owner decision on issue #3781 (2026-12-09): option B, limited to the simulator until measured.

## Decision

1. In the simulator, behind `FEATURE_BRACKET_EXITS` (default `false`), every entry carries a stop and a target at twice the stop distance.
2. Quantity = 0.25 % of capital / stop distance. Open risk of all positions is at most 1 % of capital. Positions of one asset class count as one until their correlation is measured.
3. The rule enters the order intent contract and risk-execution only after the walk-forward validates it. The simulator and execution then apply the same rule.

## Consequences

- The exposure cap per instrument bounds the shortest stop: 0.25 % / 10 % = 2.5 %.
- A round trip (0.30 %) costs 0.06R at a 5 % stop: tight stops are expensive. A stop does not hold on a price gap.
- The model manifest declares its exit rule; admission (ADR-0069) is reviewed with it.
- Abandon criterion: if at 2027-01-31 the walk-forward (2 symbols × 3 seeds) with the rule does not give a test Sharpe above 0 and above the variant without it, beyond the spread between seeds, the flag and its code are removed.

## Alternatives Considered

- Free DQN exit (A): the 1:2 ratio stays unverifiable.
- Stop without target (C): keeps the winning exit with the DQN; not chosen.
