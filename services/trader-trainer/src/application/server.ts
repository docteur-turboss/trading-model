import { redisReadinessCheck } from "@trading-model/persistence/redis-readiness";
import { ServiceId } from "@trading-model/primitives/primitives";
import { svidReadinessCheck } from "@trading-model/runtime-http/readiness";
import { createServiceServer } from "@trading-model/runtime-http/service-server-factory";

import {
	TRAINER_ROUTES,
	type TrainerRoutesOptions,
} from "../adapters/inbound/http/routes";
import { metricsHandler } from "../config/metrics";
import { ENV } from "../infrastructure/config/env";
import type { Trainer } from "./trainer";

/** Create and return a secure Express server with trader-trainer routes. */
export function createServer(trainer: Trainer, models: TrainerRoutesOptions) {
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
