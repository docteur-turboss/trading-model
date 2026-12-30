import { redisReadinessCheck } from "@trading-model/persistence/redis-readiness";
import { ServiceId } from "@trading-model/primitives/primitives";
import { svidReadinessCheck } from "@trading-model/runtime-http/readiness";
import { createServiceServer } from "@trading-model/runtime-http/service-server-factory";
import { DECISION_ROUTES } from "../adapters/inbound/http/routes";
import { ENV } from "../config/env";
import { metricsHandler } from "../config/metrics";
import type { EngineState } from "../domain/engine-state";

/** The service only reads and sends (ADR-0087): its one route reads the engine state. */
export function createServer(engine: EngineState) {
	return createServiceServer({
		env: ENV,
		serviceId: ServiceId.of("decision-consumer"),
		routes: (app) => {
			app.get("/metrics", metricsHandler);
			app.use(DECISION_ROUTES(engine));
		},
		readiness: [svidReadinessCheck(ENV), redisReadinessCheck(ENV)],
	});
}
