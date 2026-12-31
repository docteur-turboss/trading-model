import { normalizeError } from "@trading-model/contracts/errors";
import { getLogger } from "@trading-model/contracts/logger-registry";
import type { DurationMs } from "@trading-model/primitives/primitives";
import { runJob } from "@trading-model/runtime-http/correlation-id";
import { TimerHandle } from "@trading-model/runtime-http/timer-handle";
import {
	RISK_DAILY_LOSS,
	RISK_DRAWDOWN_RATIO,
	RISK_EQUITY,
	RISK_EXPOSURE_RATIO,
	RISK_FEES,
	RISK_KILL_SWITCH,
	RISK_LEDGER_DAYS,
	RISK_MARKET_DATA_AGE_SECONDS,
	RISK_MODEL_DRAWDOWN_RATIO,
	RISK_MODEL_PNL,
	RISK_OPEN_ORDERS,
	RISK_RECONCILIATION_MISMATCH,
	RISK_TICK_FAILURES,
} from "../config/metrics";
import type { RiskExecution } from "./risk-execution";

/**
 * Publishes the risk gauges, then every `intervalMs` replays the outbox and
 * runs a risk tick; returns the stop, which resolves once the order queue and
 * then the outbox are idle.
 */
export function startRiskLoop({
	risk,
	outbox,
	mode,
	intervalMs,
}: {
	risk: Pick<RiskExecution, "status" | "tick" | "idle">;
	outbox: { replay(): unknown; idle(): Promise<void> };
	mode: string;
	intervalMs: DurationMs;
}): () => Promise<void> {
	const publish = () => {
		const snapshot = risk.status();
		RISK_KILL_SWITCH.set(
			{ mode, scope: "global" },
			snapshot.killSwitch.global ? 1 : 0
		);
		RISK_KILL_SWITCH.set(
			{ mode, scope: "symbol" },
			Object.keys(snapshot.killSwitch.symbols).length > 0 ? 1 : 0
		);
		RISK_RECONCILIATION_MISMATCH.set({ mode }, snapshot.mismatch ? 1 : 0);
		RISK_EXPOSURE_RATIO.set({ mode }, snapshot.exposureRatio);
		RISK_DAILY_LOSS.set({ mode }, snapshot.dailyLoss);
		RISK_EQUITY.set({ mode }, snapshot.equity);
		RISK_DRAWDOWN_RATIO.set({ mode }, snapshot.drawdownRatio);
		RISK_MODEL_PNL.reset();
		RISK_MODEL_DRAWDOWN_RATIO.reset();
		for (const model of snapshot.models) {
			const labels = {
				mode,
				symbol: model.symbol,
				model_version: model.version,
			};
			RISK_MODEL_PNL.set(labels, model.pnl);
			RISK_MODEL_DRAWDOWN_RATIO.set(labels, model.drawdownRatio);
		}
		RISK_LEDGER_DAYS.set({ mode }, snapshot.days);
		RISK_FEES.set({ mode }, snapshot.fees);
		RISK_OPEN_ORDERS.set({ mode }, snapshot.openOrders);
	};
	// Computed at each scrape: the age keeps growing while a tick never finishes.
	Object.assign(RISK_MARKET_DATA_AGE_SECONDS, {
		collect: () =>
			RISK_MARKET_DATA_AGE_SECONDS.set(
				{ mode },
				risk.status().oldestPriceAgeSeconds
			),
	});
	publish();
	RISK_TICK_FAILURES.inc({ mode }, 0);
	const timer = new TimerHandle();
	timer.startInterval(() => {
		void outbox.replay();
		// The switch may engage in memory during a failed tick: republish the gauges either way.
		// biome-ignore lint/plugin: onError below already logs and counts the failure
		void runJob(
			"risk-execution.tick",
			() => risk.tick(),
			(error) => {
				const { message, stack } = normalizeError(error);
				getLogger().error("risk tick failed", { error: message, stack });
				RISK_TICK_FAILURES.inc({ mode });
			}
		)
			.catch(() => undefined)
			.then(publish);
	}, intervalMs);
	return async () => {
		timer.stop();
		// Queue first: its last operations still publish into the outbox.
		await risk.idle();
		await outbox.idle();
	};
}
