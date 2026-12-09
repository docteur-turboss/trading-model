import { ServiceId } from "@trading-model/primitives/primitives";
import { metricsHandler } from "@trading-model/runtime-http/metrics-handler";
import { svidReadinessCheck } from "@trading-model/runtime-http/readiness";
import { createServiceServer } from "@trading-model/runtime-http/service-server-factory";
import { FINANCIAL_ROUTES } from "../adapters/inbound/http/routes";
import * as db from "../config/db";
import { SIGNAL_REGISTRY } from "../config/signal-registry";
import { ENV } from "../infrastructure/config/env";

/**
 * Secure Express server: financial routes, address manager, metrics. The
 * scraper subscribes to nothing and publishes nothing, so it mounts no bus route.
 */
export function createServer() {
	return createServiceServer({
		env: ENV,
		serviceId: ServiceId.of("financial-scraper"),
		routes: (app) => {
			app.use("/", FINANCIAL_ROUTES(db, SIGNAL_REGISTRY));
			app.get("/metrics", metricsHandler);
		},
		readiness: [
			svidReadinessCheck(ENV),
			{
				name: "mysql",
				check: async () => {
					await db.pingDatabase();
					return true;
				},
			},
		],
	});
}
