import { ServiceId } from "@trading-model/primitives/primitives";
import { createServiceServer } from "@trading-model/runtime-http/service-server-factory";
import type { Application } from "express";

import { FINANCIAL_ROUTES } from "../adapters/inbound/http/routes";
import * as db from "../config/db";
import { metricsHandler } from "../config/metrics";
import { SIGNAL_REGISTRY } from "../config/signal-registry";
import { ENV } from "../infrastructure/config/env";

function _registerScraperRoutes(app: Application): void {
	app.use("/", FINANCIAL_ROUTES(db, SIGNAL_REGISTRY));
	app.get("/metrics", metricsHandler);
}

/**
 * Secure Express server: financial routes, address manager, metrics. The
 * scraper subscribes to nothing and publishes nothing, so it mounts no bus route.
 */
export function createServer() {
	return createServiceServer({
		env: ENV,
		serviceId: ServiceId.of("financial-scraper"),
		routes: _registerScraperRoutes,
		readiness: [
			{
				name: "mysql",
				check: async () => {
					// The callback pool's query() returns no promise: awaiting it
					// never surfaced the result and readiness stayed down.
					await db.DATABASE.promise().query("SELECT 1");
					return true;
				},
			},
		],
	});
}
