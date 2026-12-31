import { ALLOCATOR_MODEL_SYMBOL } from "@trading-model/contracts/order-intent";
import { createServiceBusClient } from "@trading-model/messaging-client/create-bus-client";
import { ScraperClient } from "@trading-model/model-runtime/model-api/scraper-client";
import { ModelArtifactReader } from "@trading-model/model-runtime/model-artifact-reader";
import { ModelManifest } from "@trading-model/model-runtime/model-manifest";
import { ScraperSignalHistory } from "@trading-model/model-runtime/signals/scraper-signal-history";
import { createRedisClient } from "@trading-model/persistence/redis-connection-manager";
import { redisConnectionFromEnv } from "@trading-model/persistence/redis-env";
import { DurationMs } from "@trading-model/primitives/primitives";
import { buildTlsFromEnv } from "@trading-model/runtime-http/config/tls-paths";
import { HighWaterMark } from "../adapters/outbound/high-water-mark";
import { PromotionAudit } from "../adapters/outbound/promotion-audit";
import { RiskClient } from "../adapters/outbound/risk-client";
import { createDecisionTick, startDecisionLoop } from "../application/decide";
import { createServer } from "../application/server";
import { orderLimitsFromEnv, parsePromoted } from "../domain/decision";
import { EngineState } from "../domain/engine-state";
import { ENV } from "./env";

/** Wires the service: trainer, scraper and risk clients, the promotion list and the decision pass (paper only: no broker, no kill switch). */
export async function createDecisionConsumerApp() {
	const tls = buildTlsFromEnv(ENV);
	const redis = redisConnectionFromEnv(ENV);
	if (ENV.FEATURE_HIERARCHY_DECISIONS && !redis) {
		throw new Error("FEATURE_HIERARCHY_DECISIONS needs REDIS_URL");
	}
	const promoted = parsePromoted(ENV.PROMOTED_MODELS);
	const engine = new EngineState(
		ENV.FEATURE_HIERARCHY_DECISIONS &&
			promoted.some(({ symbol }) => symbol === ALLOCATOR_MODEL_SYMBOL)
	);
	const tick = createDecisionTick({
		promoted,
		engine,
		trainer: new ModelArtifactReader(ModelManifest, ENV.TRAINER_MODEL_DIR),
		scraper: new ScraperClient(tls),
		signals: new ScraperSignalHistory(tls),
		risk: new RiskClient(tls),
		audit: new PromotionAudit(createServiceBusClient(ENV)),
		windowBars: ENV.DECISION_WINDOW_BARS,
		trainedBarsOnly: ENV.FEATURE_TRAINED_DECISION_BARS,
		allocatedCapital: ENV.RISK_ALLOCATED_CAPITAL,
		orderLimits: orderLimitsFromEnv(ENV),
		highWater:
			ENV.FEATURE_HIERARCHY_DECISIONS && redis
				? new HighWaterMark(createRedisClient(redis))
				: undefined,
	});
	const stop = startDecisionLoop(tick, DurationMs.of(ENV.DECISION_TICK_MS));
	return { server: await createServer(engine), stop };
}
