import { redisReadinessCheck } from "@trading-model/persistence/redis-readiness";
import { ServiceId } from "@trading-model/primitives/primitives";
import { svidReadinessCheck } from "@trading-model/runtime-http/readiness";
import { createServiceServer } from "@trading-model/runtime-http/service-server-factory";

import { TRAINER_ROUTES } from "../adapters/inbound/http/routes";
import { ENV } from "../config/env";
import { metricsHandler } from "../config/metrics";
import type { Trainer } from "./trainer";

export function createServer(
	trainer: Trainer,
	models: Parameters<typeof TRAINER_ROUTES>[1]
) {
	return createServiceServer({
		env: ENV,
		serviceId: ServiceId.of("trader-trainer"),
		routes: (app) => {
			app.use(TRAINER_ROUTES(trainer, models));
			app.get("/metrics", metricsHandler);
		},
		readiness: [svidReadinessCheck(ENV), redisReadinessCheck(ENV)],
	});
}
