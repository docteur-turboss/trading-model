# ADR-0069: Model Admission Verdict on the Test Segment

**Status:** Accepted
**Date:** 2026-11 (issue #880)
**Related:** [ADR-0030](./0030-mt4-point-in-time-features-and-success-criteria.md) (criteria), [ADR-0068](./0068-test-segment-for-published-model-metrics.md) (test segment), [ADR-0049](./0049-downstream-context-for-models-and-signals.md) §1.4 (admission), [ADR-0022](./0022-versioned-model-artifacts.md) (manifest), [ADR-0061](./0061-n-1-compatibility-of-public-api-and-bus-messages.md) (compatible event change)
**Verified by:** `services/trader-trainer/tests/unit/adapters/outbound/model-metrics.spec.ts`, `services/trader-trainer/tests/unit/application/trainer.spec.ts`

## Decision

1. After each session the trainer checks, on the test segment metrics of the published genome (ADR-0068), the ADR-0030 criteria one segment allows, after fees and execution costs, on one greedy pass (epsilon 0) over the test bars, the policy the replay and the use play (not the exploring, multi-episode evaluation of the selection): annualised Sharpe >= 1.0, Sortino >= 1.5, Calmar (annualised mean bar PnL / max drawdown) >= 1.0 (raised to 2.0 by [ADR-0097](./0097-trainer-measurement-gate-until-2027-02-28.md), which adds a test drawdown <= 5 % of the initial cash), and Sharpe above buy and hold's on the same test bars. Thresholds are domain constants (`ADMISSION_THRESHOLDS`, shared with `mt4-walk-forward.ts`). The t-statistic and the stability need several segments and seeds: they stay MT4 criteria.
2. No verdict without test segment metrics: validation metrics are biased by the selection. No verdict either under `MIN_ADMISSION_TEST_BARS` = 1440 test bars (one day of one-minute bars; `barsPerYear` bars, one year, when that is fewer: about 252 for daily bars, which 1440 would put out of reach): the ratios are annualised (x sqrt(`barsPerYear`), x `barsPerYear` for Calmar), and on a few dozen bars a tiny positive mean passes every threshold.
3. The manifest carries `admission: { admissible, evaluatedOn: "test", criteria, thresholds }`; `training.model.published` carries `admissible` (optional field, ADR-0061); `tt_model_admission_total{result="admissible|rejected"}` counts them. A manifest without `admission` is not admissible; the trainer counts it as `rejected`.
4. A rejected model is still stored and published: the audit-logger keeps the trace and the failure stays visible.
5. `admissible` makes a model eligible, not live: no automatic promotion. A model's first use for decision is a manual promotion, and real capital still needs MT4 to pass (ADR-0030, ADR-0049 §1.4).

## Alternatives Considered

| Alternative | Reason for Rejection |
| --- | --- |
| Do not publish rejected models | Hides the failure and loses the event the audit-logger records |
| Leave the check to the consumer | It has neither the test segment nor buy and hold on its bars |
| Also require the t-statistic and the stability | Undefined on one segment and one seed |

## Consequences

Amended (issue #3357): the published Calmar is clamped to [-100, 100] after annualisation (a curve without drawdown reached millions; thresholds and verdicts unchanged), and a model without any executed trade on the test pass is not admissible.

Amended (issue #2187): the test segment must also cover `MIN_ADMISSION_TEST_DAYS` = 30 days of bars (`ceil(30 × barsPerYear / 365)`, the larger of the two minimums applies; 43 230 one-minute bars, hourly bars: 720, so the 1440 floor applies). The verdict carries `admission.attempt` (optional, ADR-0061): the rank of the verdict for the symbol, one above the larger of the newest recorded `attempt` and the versions the store still holds, so retention pruning never lowers it; a reader can discount a model that passed on a late try. Every asset manifest also carries it as top-level `attempt`, verdict or not, and the next rank is read from there first (issue #3981); a model whose rank the store cannot give is not stored. Several seeds stay with the manual MT4 promotion: one training run produces one genome, and the t-statistic and stability need several segments (ADR-0030).

Even 1440 test bars make one noisy estimate: an admissible model may be lucky (ADR-0030 results), hence the manual promotion. A window of 500 bars (67 test bars at split 0.15) never gave a verdict: one-minute bars need 43 230 test bars. Measured on synthetic random walks (2 symbols, default GA settings, in process): 290 000 bars at split 0.15 peak at 1095 MB RSS and 8.5 s per genome evaluation (36 evaluations in the 300 s budget); 145 000 bars at split 0.3 peak at 960 MB and 3.2 s per evaluation (95 evaluations), 43 500 test bars, `admission` filled. The default is `TRAINER_DATA_WINDOW` 145000 with `TRAINER_TEST_SPLIT` 0.3 and a 2 GiB memory limit. Without `--max-old-space-size`, V8 derives its heap cap from the cgroup: `docker run --memory=2g node:26.13.1-alpine` reports `heap_size_limit` 1072 MB, too close to the 960 MB RSS peak, so the trainer caps the main heap at 640 MB (the main thread holds ~110 MB at the default window: buffer 50, window sets 38, wire steps 23, measured with `v8.getHeapStatistics()`) (`NODE_OPTIONS=--max-old-space-size=640`, K8s and compose) and the training worker heap at 1024 MB (`resourceLimits`), leaving ~380 MB of the limit for non-heap memory. The heap peak under that cap was not re-measured in a container. Manifests written before this ADR have no `admission`.

The trainer retrains in a loop and recomputes the verdict on a test segment that overlaps from one cycle to the next: the verdict of the latest model is a choice made on the test, repeated. The promoter counts the verdicts already given on overlapping bars from `replay.from`/`testFrom`/`to` of the manifests (ADR-0079): same symbol and interval, overlapping `testFrom`..`to`. Train, validation and test are separated by `EMBARGO_STEPS` steps (the features' maximum lookback, issue #1648).
