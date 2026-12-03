import { metricsHandler } from "@trading-model/runtime-http/metrics-handler";
import promClient from "prom-client";

/** Every series carries the execution mode (ADR-0064 §6). */
export const RISK_ORDERS_TOTAL = new promClient.Counter({
	name: "risk_orders_total",
	help: "Order intents by mode and outcome (a status, or rejected:<reason>)",
	labelNames: ["mode", "outcome"] as const,
});

export const RISK_INTENT_DURATION_SECONDS = new promClient.Histogram({
	name: "risk_intent_duration_seconds",
	help: "Duration of submitIntent (admission, queue, pre-trade checks, state writes, broker)",
	labelNames: ["mode"] as const,
	// 2.5 is the RiskIntentSlow threshold, 5 the timeout of the decision-consumer client.
	buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
});

export const RISK_KILL_SWITCH = new promClient.Gauge({
	name: "risk_kill_switch",
	help: "1 while the kill switch is engaged, by mode and scope (global or symbol)",
	labelNames: ["mode", "scope"] as const,
});

export const RISK_RECONCILIATION_MISMATCH = new promClient.Gauge({
	name: "risk_reconciliation_mismatch",
	help: "1 when the last reconciliation with the broker found a difference",
	labelNames: ["mode"] as const,
});

export const RISK_MARKET_DATA_AGE_SECONDS = new promClient.Gauge({
	name: "risk_market_data_age_seconds",
	help: "Age of the stalest reference price among the allowed instruments, less the tolerance of its bars beyond 15 min",
	labelNames: ["mode"] as const,
});

export const RISK_EXPOSURE_RATIO = new promClient.Gauge({
	name: "risk_exposure_ratio",
	help: "Global exposure (positions at their marks) over the allocated capital; compare with globalExposurePct",
	labelNames: ["mode"] as const,
});

export const RISK_DAILY_LOSS = new promClient.Gauge({
	name: "risk_daily_loss",
	help: "Loss since the start of the UTC day, in quote currency (0 when in profit)",
	labelNames: ["mode"] as const,
});

export const RISK_EQUITY = new promClient.Gauge({
	name: "risk_equity",
	help: "Equity (cash plus positions at their marks), in quote currency",
	labelNames: ["mode"] as const,
});

export const RISK_DRAWDOWN_RATIO = new promClient.Gauge({
	name: "risk_drawdown_ratio",
	help: "Drawdown from the high-water mark over its limit (drawdownPct x allocatedCapital): 1 = kill switch",
	labelNames: ["mode"] as const,
});

export const RISK_OPEN_ORDERS = new promClient.Gauge({
	name: "risk_open_orders",
	help: "Orders not yet in a final state",
	labelNames: ["mode"] as const,
});

export const RISK_TICK_FAILURES = new promClient.Counter({
	name: "risk_tick_failures_total",
	help: "Risk ticks that threw (state write, reconciliation), by mode",
	labelNames: ["mode"] as const,
});

export const RISK_OUTBOX_PENDING = new promClient.Gauge({
	name: "risk_outbox_pending",
	help: "Audit events waiting in the outbox file: refused by the bus or behind a refused one",
});

export const RISK_OUTBOX_DROPPED = new promClient.Counter({
	name: "risk_outbox_dropped_total",
	help: "Audit events dropped because the outbox was full (lost from the audit chain)",
});

export { metricsHandler };
