import "./telemetry";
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
	onStop: async () => {
		await _stop?.();
		await shutdownTelemetry();
	},
});
