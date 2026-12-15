import "./telemetry";
import { DurationMs } from "@trading-model/primitives/primitives";
import { createBootstrap } from "@trading-model/runtime-http/bootstrap";
import { logger } from "@trading-model/runtime-http/logger";
import { shutdownTelemetry } from "@trading-model/runtime-http/telemetry";
import { type AuditLoggerApp, createAuditLoggerApp } from "../config/container";
import { ENV } from "../config/env";

let _context: Omit<AuditLoggerApp, "server"> | null = null;
let stopChainAudit: (() => Promise<void>) | undefined;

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
		stopChainAudit = _context.startChainAudit();
		logger.info("Audit Logger fully operational", {
			context: {
				port: ENV.PORT,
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
		const { brokerMessage, pool, pingPool } = _context;
		await stopChainAudit?.();
		await brokerMessage.stop();
		await Promise.all([pool.end(), pingPool.end()]);
		_context = null;
		await shutdownTelemetry();
	},
});
