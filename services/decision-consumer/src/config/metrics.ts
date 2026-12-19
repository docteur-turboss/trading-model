import { metricsHandler } from "@trading-model/runtime-http/metrics-handler";
import promClient from "prom-client";

/** `outcome`: hold, a risk-execution status, or `rejected` with its `reason` code (ADR-0064 §2). */
export const DECISION_INTENTS_TOTAL = new promClient.Counter({
	name: "decision_intents_total",
	help: "Decisions of the promoted models, by risk-execution outcome and rejection reason",
	labelNames: ["outcome", "reason"] as const,
});

/** `reason`: not-admissible, unsupported-interval, missing-bar, gap, inconsistent-bar, covered-by-hierarchy, high-water-lost (alert), error. */
export const DECISION_SKIPPED_TOTAL = new promClient.Counter({
	name: "decision_skipped_total",
	help: "Passes of a promoted model that decided nothing, by reason",
	labelNames: ["reason"] as const,
});
// Series exists at 0 from start, so increase() sees the first failure after a pod start (DecisionPassFailing).
DECISION_SKIPPED_TOTAL.inc({ reason: "error" }, 0);

/** Orders of a hierarchy target that risk-execution (or the sizing caps) did not let through in full, by reason (ADR-0076 §8). */
export const DECISION_TARGET_SHORTFALL_TOTAL = new promClient.Counter({
	name: "decision_target_shortfall_total",
	help: "Hierarchy target positions not reached by the executed orders, by rejection reason",
	labelNames: ["reason"] as const,
});

export const DECISION_PASS_DURATION_SECONDS = new promClient.Histogram({
	name: "decision_pass_duration_seconds",
	help: "Duration of one decision pass over the promoted models",
	buckets: [0.01, 0.05, 0.1, 0.5, 1, 2.5, 5, 10, 30, 60],
});

export const DECISION_BAR_TO_SEND_SECONDS = new promClient.Histogram({
	name: "decision_bar_to_send_seconds",
	help: "Delay from the close of the decided bar to the sending of its intent",
	// Up to hours: a daily bar lands ~1 h 30 after its close.
	buckets: [5, 15, 60, 300, 900, 3600, 5400, 7200, 14400, 28800],
});

export { metricsHandler };
