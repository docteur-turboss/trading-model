import { pingDatabase } from "@trading-model/persistence/mysql-ping";
import { ServiceId } from "@trading-model/primitives/primitives";
import { svidReadinessCheck } from "@trading-model/runtime-http/readiness";
import { createServiceServer } from "@trading-model/runtime-http/service-server-factory";
import type { Application } from "express";
import type { Pool } from "mysql2/promise";
import { eventsRoutes } from "../adapters/inbound/http/events.routes";
import type { AuditRepository } from "../adapters/outbound/persistence/audit-repository";
import { ENV } from "../config/env";
import { metricsHandler } from "../config/metrics";

export const PING_TIMEOUT_MS = 2000;

export function createServer(auditRepo: AuditRepository, pingPool: Pool) {
	return createServiceServer({
		env: ENV,
		serviceId: ServiceId.of("audit-logger"),
		routes: (app) => {
			_registerRoutes(app, auditRepo);
		},
		// No `redis`: a bus outage must not take down the MySQL read API.
		readiness: [
			svidReadinessCheck(ENV),
			{
				name: "mysql",
				check: async () => {
					await pingDatabase(pingPool, PING_TIMEOUT_MS);
					return true;
				},
			},
		],
	});
}

function _registerRoutes(app: Application, auditRepo: AuditRepository): void {
	app.use("/", eventsRoutes(auditRepo));
	app.get("/metrics", metricsHandler);
}
