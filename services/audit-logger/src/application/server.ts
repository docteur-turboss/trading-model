import { createDbConfigFromEnv } from "@trading-model/persistence/mysql-env";
import { ServiceId } from "@trading-model/primitives/primitives";
import { svidReadinessCheck } from "@trading-model/runtime-http/readiness";
import { createServiceServer } from "@trading-model/runtime-http/service-server-factory";
import type { Application } from "express";
import { createPool, type Pool } from "mysql2/promise";
import { eventsRoutes } from "../adapters/inbound/http/events.routes";
import type { AuditRepository } from "../adapters/outbound/persistence/audit-repository";
import { ENV } from "../config/env";
import { metricsHandler } from "../config/metrics";

const PING_TIMEOUT_MS = 2000;

/** Pool of one connection, apart from the audit pool: a saturated audit pool must not make the pod unready. */
export function createPingPool(): Pool {
	return createPool({
		...createDbConfigFromEnv(),
		connectionLimit: 1,
		connectTimeout: PING_TIMEOUT_MS,
	});
}

async function ping(pingPool: Pool): Promise<true> {
	const connection = await pingPool.getConnection();
	try {
		await connection.query({ sql: "SELECT 1", timeout: PING_TIMEOUT_MS });
	} catch (error) {
		// A timed-out query still occupies the connection: drop it, the next ping reconnects.
		connection.destroy();
		throw error;
	}
	connection.release();
	return true;
}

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
				check: () => ping(pingPool),
			},
		],
	});
}

function _registerRoutes(app: Application, auditRepo: AuditRepository): void {
	app.use("/", eventsRoutes(auditRepo));
	app.get("/metrics", metricsHandler);
}
