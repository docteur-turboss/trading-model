import { redisReadinessCheck } from "@trading-model/persistence/redis-readiness";
import { ServiceId } from "@trading-model/primitives/primitives";
import { svidReadinessCheck } from "@trading-model/runtime-http/readiness";
import { createServiceServer } from "@trading-model/runtime-http/service-server-factory";
import { ENV } from "../config/env";
import { metricsHandler } from "../config/metrics";

export function createServer() {
	return createServiceServer({
		env: ENV,
		serviceId: ServiceId.of("model-evaluator"),
		routes: (app) => {
			app.get("/metrics", metricsHandler);
		},
		readiness: [svidReadinessCheck(ENV), redisReadinessCheck(ENV)],
	});
}
