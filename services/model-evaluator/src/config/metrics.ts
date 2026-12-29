import { metricsHandler } from "@trading-model/runtime-http/metrics-handler";
import promClient from "prom-client";

/** Greedy replayed minus trainer-published test Sharpe of the newest model of a symbol (ADR-0079). */
export const MODEL_REPLAY_SHARPE_GAP = new promClient.Gauge({
	name: "model_replay_sharpe_gap",
	help: "Annualised test Sharpe of the greedy replay minus the one the trainer published, newest model per symbol",
	labelNames: ["symbol"] as const,
});

/** One per recorded evaluation: `done`, or the failure reason up to its `:`. */
export const MODEL_EVALUATIONS_TOTAL = new promClient.Counter({
	name: "model_evaluations_total",
	help: "Evaluations of published models by outcome",
	labelNames: ["outcome"] as const,
});
// Series exist at 0 from start, so increase() sees the first failure after a pod start (ModelReplayFailing).
for (const outcome of [
	"done",
	"no-window",
	"analyst-alone",
	"encoder-alone",
	"unsupported-interval",
	"no-components",
	"signals-incomplete",
	"inputs-incomplete",
	"missing-candles",
	"replay-error",
]) {
	MODEL_EVALUATIONS_TOTAL.inc({ outcome }, 0);
}

export { metricsHandler };
