import "./telemetry";
import { DurationMs } from "@trading-model/primitives/primitives";
import { createBootstrap } from "@trading-model/runtime-http/bootstrap";
import { shutdownTelemetry } from "@trading-model/runtime-http/telemetry";
import {
	createRiskExecutionApp,
	type RiskExecutionApp,
} from "../config/container";

let _app: RiskExecutionApp | null = null;

createBootstrap({
	name: "Risk Execution",
	createServer: async () => {
		_app = await createRiskExecutionApp();
		return _app.server;
	},
	// Grace 30 s: preStop 10 s, 5 s forced exit.
	shutdown: {
		onStopTimeoutMs: DurationMs.of(10_000),
		deadlineMs: DurationMs.of(14_000),
	},
	onStop: async () => {
		await _app?.stop();
		await shutdownTelemetry();
	},
});
