import { createServiceBusClient } from "@trading-model/messaging-client/create-bus-client";
import { ScraperClient } from "@trading-model/model-runtime/model-api/scraper-client";
import { ModelArtifactReader } from "@trading-model/model-runtime/model-artifact-reader";
import { ModelManifest } from "@trading-model/model-runtime/model-manifest";
import { DurationMs } from "@trading-model/primitives/primitives";
import { buildTlsFromEnv } from "@trading-model/runtime-http/config/tls-paths";
import { PromotionAudit } from "../adapters/outbound/promotion-audit";
import { RiskClient } from "../adapters/outbound/risk-client";
import { createDecisionTick, startDecisionLoop } from "../application/decide";
import { createServer } from "../application/server";
import { orderLimitsFromEnv, parsePromoted } from "../domain/decision";
import { ENV } from "./env";

/** Wires the service: trainer, scraper and risk clients, the promotion list and the decision pass (paper only: no broker, no kill switch). */
export async function createDecisionConsumerApp() {
	const tls = buildTlsFromEnv(ENV);
	const tick = createDecisionTick({
		promoted: parsePromoted(ENV.PROMOTED_MODELS),
		trainer: new ModelArtifactReader(ModelManifest, ENV.TRAINER_MODEL_DIR),
		scraper: new ScraperClient(tls),
		risk: new RiskClient(tls),
		audit: new PromotionAudit(createServiceBusClient(ENV)),
		windowBars: ENV.DECISION_WINDOW_BARS,
		trainedBarsOnly: ENV.FEATURE_TRAINED_DECISION_BARS,
		allocatedCapital: ENV.RISK_ALLOCATED_CAPITAL,
		orderLimits: orderLimitsFromEnv(ENV),
	});
	const stop = startDecisionLoop(tick, DurationMs.of(ENV.DECISION_TICK_MS));
	return { server: await createServer(), stop };
}
