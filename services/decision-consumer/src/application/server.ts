import { redisReadinessCheck } from "@trading-model/persistence/redis-readiness";
import { ServiceId } from "@trading-model/primitives/primitives";
import { svidReadinessCheck } from "@trading-model/runtime-http/readiness";
import { createServiceServer } from "@trading-model/runtime-http/service-server-factory";
import type { Application } from "express";
import { ENV } from "../config/env";
import { metricsHandler } from "../config/metrics";

/** No business route: the service only reads and sends (ADR-0087). */
export function createServer() {
	return createServiceServer({
		env: ENV,
		serviceId: ServiceId.of("decision-consumer"),
		routes: (app: Application) => {
			app.get("/metrics", metricsHandler);
		},
		readiness: [svidReadinessCheck(ENV), redisReadinessCheck(ENV)],
	});
}
