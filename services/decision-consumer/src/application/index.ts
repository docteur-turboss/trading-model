import "./telemetry";
import { DurationMs } from "@trading-model/primitives/primitives";
import { createBootstrap } from "@trading-model/runtime-http/bootstrap";
import { shutdownTelemetry } from "@trading-model/runtime-http/telemetry";
import { createDecisionConsumerApp } from "../config/container";

let _stop: (() => Promise<void>) | null = null;

createBootstrap({
	name: "Decision Consumer",
	createServer: async () => {
		const { server, stop } = await createDecisionConsumerApp();
		_stop = stop;
		return server;
	},
	shutdown: {
		onStopTimeoutMs: DurationMs.of(12_000),
		deadlineMs: DurationMs.of(16_000),
	},
	onStop: async () => {
		await _stop?.();
		await shutdownTelemetry();
	},
});
