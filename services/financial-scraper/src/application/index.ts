import "./telemetry";
import { DurationMs } from "@trading-model/primitives/primitives";
import { createBootstrap } from "@trading-model/runtime-http/bootstrap";
import { shutdownTelemetry } from "@trading-model/runtime-http/telemetry";
import { createCollector } from "../config/container";
import { closeDatabase } from "../config/db";
import { ENV } from "../config/env";
import { createServer } from "./server";
import type { Job } from "./source-quarantine";

let collector: Job | null = null;

createBootstrap({
	name: "Financial Scraper",
	createServer,
	onStart: () => {
		collector = createCollector(ENV);
		collector?.start();
	},
	// Grace 60 s: preStop 10 s, 5 s forced exit.
	shutdown: {
		onStopTimeoutMs: DurationMs.of(30_000),
		deadlineMs: DurationMs.of(40_000),
	},
	onStop: async () => {
		// Before leaving discovery: the cycle in flight still needs the database.
		await collector?.stop();
		await shutdownTelemetry();
		// Last: the cycle used it.
		await closeDatabase();
	},
});
