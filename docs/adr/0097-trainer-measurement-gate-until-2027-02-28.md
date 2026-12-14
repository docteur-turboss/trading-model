# ADR-0097: Trainer Measured Until 2027-02-28, Then Frozen Without an Admissible Model

**Status:** Accepted
**Date:** 2026-12
**Related:** [ADR-0001](./0001-ga-dqn-training.md), [ADR-0030](./0030-mt4-point-in-time-features-and-success-criteria.md), [ADR-0069](./0069-model-admission-verdict-on-the-test-segment.md), [ADR-0076](./0076-multi-asset-trainer-shared-encoders-and-agent-hierarchy.md), issue #3778
**Verified by:** `services/trader-trainer/tests/unit/adapters/outbound/model-metrics.spec.ts` (admission thresholds, test drawdown); `packages/model-runtime/tests/unit/env/wallet-manager.spec.ts` (reference strategy); walk-forward results: ADR-0030, run of 2026-12-13 (daily bars, 2 symbols × 3 seeds, sha `6425537f0`, #3861)

## Context

After three measurement campaigns no model is admissible (0 of 30 on bench #2423) and the out-of-sample Sharpe of the walk-forward is negative (−3.31, ADR-0030). The owner's profile (10 to 20 % a year for at most 5 % of loss) implies a Calmar of 2 to 4; admission asks 1.0. Owner decision on issue #3778 (2026-12-09): option B with raised thresholds.

## Decision

1. Until 2027-02-28 the trainer receives measurements only: the walk-forward replayed at the current sha, a simple reference strategy in the same simulator, and the daily bars of the registry assets.
2. `ADMISSION_THRESHOLDS.minCalmar` becomes 2.0, and a maximum drawdown of 5 % on the test segment is added.
   The reference is an equal-weight buy and hold (`holdReferencePnl`, `@trading-model/model-runtime`): each asset bought once for an equal share of the exposure cap, costs included, then held; it is the passive portfolio the owner's profile would fall back on. `mt4-walk-forward.ts` applies the admission Calmar and drawdown checks to it on the same test segments.
3. At 2027-02-28, without a model admissible on at least 2 symbols × 3 seeds (ADR-0030 criteria), the trainer is frozen: maintenance only. If the reference strategy fails too, active trading is closed and the reference becomes the passive portfolio.

## Consequences

- New trainer feature issues are suspended until the deadline. The hierarchy steps of ADR-0076 are an owner exception (issue #3779, option A: built now).
- Owner exception of 2026-12-13 (issue #4179): the gaps between the trainer and the target multi-asset architecture may be built now, without the move to 16 000 assets. Issues: #4179, #4180, #4181, #4182, #4183, #4184, #4185, #4186, #4187, #4188, #4189. Decisions 2 and 3 are unchanged.
- ADR-0030 receives the new results. The decision is reviewed each month in the profit-risk report.
- Risk: three months of walk-forward cover few market regimes.

## Alternatives Considered

- Continue without a deadline (A), or stop now for the passive portfolio (C).
