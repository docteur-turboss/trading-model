import { join } from "node:path";
import { normalizeError } from "@trading-model/contracts/errors";
import { getLogger } from "@trading-model/contracts/logger-registry";
import { DurationMs, ServiceId } from "@trading-model/primitives/primitives";
import { buildTlsFromEnv } from "@trading-model/runtime-http/config/tls-paths";
import { svidReadinessCheck } from "@trading-model/runtime-http/readiness";
import { createServiceServer } from "@trading-model/runtime-http/service-server-factory";
import { createHandlers, mountRiskRoutes } from "../adapters/inbound/handlers";
import { acquireStateLock, JsonFile } from "../adapters/outbound/json-file";
import { PaperBroker } from "../adapters/outbound/paper-broker";
import { ScraperPrices } from "../adapters/outbound/scraper-prices";
import { TrainerAdmission } from "../adapters/outbound/trainer-admission";
import { RiskExecution } from "../application/risk-execution";
import { startRiskLoop } from "../application/risk-loop";
import { assertExecutionLock } from "../domain/execution-mode";
import { RiskLimits } from "../domain/limits";
import type { RiskState } from "../domain/state";
import { createRiskOutbox, publishRiskEvent } from "./audit";
import { ENV } from "./env";
import { RISK_ORDERS_TOTAL } from "./metrics";

export type RiskExecutionApp = Awaited<
	ReturnType<typeof createRiskExecutionApp>
>;

/**
 * Wires the service. Refuses to start on a forbidden mode/environment/keys
 * combination or on limits above their ceiling (fail closed, ADR-0064 §2, §6).
 */
export async function createRiskExecutionApp() {
	const hasLiveKeys = Boolean(ENV.BROKER_API_KEY || ENV.BROKER_API_SECRET);
	assertExecutionLock({
		mode: ENV.EXECUTION_MODE,
		env: ENV.DEPLOYMENT_ENV,
		hasLiveKeys,
	});
	if (ENV.EXECUTION_MODE === "live") {
		throw new Error(
			"EXECUTION_MODE=live: no live broker adapter in this release (ADR-0064 §9)"
		);
	}
	const { FEATURE_ALLOCATOR_LEVERAGE: leverage } = ENV;
	const limits = RiskLimits.parse({
		...JSON.parse(ENV.RISK_LIMITS_JSON),
		allocatedCapital: ENV.RISK_ALLOCATED_CAPITAL,
		instruments: JSON.parse(ENV.RISK_INSTRUMENTS),
		...(!leverage && {
			maxLeverage: 1,
			maxHedgeFraction: 0,
		}),
	});
	const mode = ENV.EXECUTION_MODE;
	const tls = buildTlsFromEnv(ENV);
	await acquireStateLock(ENV.RISK_STATE_DIR);
	let risk: RiskExecution | undefined;
	let lostBeforeRisk = false;
	const onDropped = () => {
		if (!risk) {
			// The startup replay inside `createRiskOutbox` can drop before `risk` exists.
			lostBeforeRisk = true;
			return;
		}
		void risk.auditLost().catch((error) =>
			getLogger().error("kill switch on dropped audit event failed", {
				error: normalizeError(error),
			})
		);
	};
	const outbox = await createRiskOutbox(
		new JsonFile(join(ENV.RISK_STATE_DIR, "risk-event-outbox.json")),
		new JsonFile(join(ENV.RISK_STATE_DIR, "risk-notice-outbox.json")),
		onDropped
	);
	risk = new RiskExecution({
		limits,
		mode,
		ownerActor: ENV.RISK_OWNER_ACTOR,
		broker: new PaperBroker(
			new JsonFile(join(ENV.RISK_STATE_DIR, "paper-ledger.json")),
			limits.allocatedCapital,
			limits.feeBps,
			limits.slippageBps
		),
		store: new JsonFile<RiskState>(join(ENV.RISK_STATE_DIR, "state.json")),
		daily: new JsonFile(join(ENV.RISK_STATE_DIR, "portfolio-daily.json")),
		admission: new TrainerAdmission(ENV.TRAINER_MODEL_DIR),
		prices: new ScraperPrices(tls),
		flushed: () => outbox.flushed(),
		emit: (event, fields) => {
			getLogger().info(event, fields);
			publishRiskEvent(outbox, event, fields);
		},
	});
	await risk.start();
	if (lostBeforeRisk) {
		onDropped();
	}

	const stop = startRiskLoop({
		risk,
		outbox,
		mode,
		intervalMs: DurationMs.of(ENV.RISK_TICK_MS),
	});

	const handlers = createHandlers(risk, (outcome) =>
		RISK_ORDERS_TOTAL.inc({ mode, outcome })
	);
	const server = await createServiceServer({
		env: ENV,
		serviceId: ServiceId.of("risk-execution"),
		routes: (app) => mountRiskRoutes(app, handlers),
		// No `redis`, no reconciliation: the kill switch stays reachable through the gateway during a bus outage or a mismatch (orders are refused `not_reconciled`).
		readiness: [svidReadinessCheck(ENV)],
	});
	return { server, stop };
}
