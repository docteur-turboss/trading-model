import "./telemetry";
import { DurationMs } from "@trading-model/primitives/primitives";
import { createBootstrap } from "@trading-model/runtime-http/bootstrap";
import { logger } from "@trading-model/runtime-http/logger";
import { shutdownTelemetry } from "@trading-model/runtime-http/telemetry";
import { type AuditLoggerApp, createAuditLoggerApp } from "../config/container";
import { ENV } from "../infrastructure/config/env";

let _context: Omit<AuditLoggerApp, "server"> | null = null;

createBootstrap({
	name: "Audit Logger",
	createServer: async () => {
		const { server, ...resources } = await createAuditLoggerApp();
		_context = resources;

		return server;
	},
	onStart: () => {
		if (!_context) {
			return;
		}
		_context.chainAuditScheduler.start();
		logger.info("Audit Logger fully operational", {
			context: {
				port: ENV.PORT,
				mongoUri: ENV.MONGODB_URI,
			},
		});
	},
	// Grace 30 s: preStop 10 s, 5 s forced exit.
	shutdown: {
		onStopTimeoutMs: DurationMs.of(10_000),
		deadlineMs: DurationMs.of(14_000),
	},
	onStop: async () => {
		if (!_context) {
			await shutdownTelemetry();
			return;
		}
		const { brokerMessage, mongoManager, chainAuditScheduler } = _context;
		chainAuditScheduler.stop();
		await brokerMessage.stop();
		await mongoManager.close();
		_context = null;
		await shutdownTelemetry();
	},
});
