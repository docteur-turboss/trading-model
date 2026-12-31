import "./telemetry";
import { createBootstrap } from "@trading-model/runtime-http/bootstrap";
import { shutdownTelemetry } from "@trading-model/runtime-http/telemetry";

import { createServer } from "./server";

createBootstrap({
	name: "AdminInterface",
	createServer,
	onStop: () => shutdownTelemetry(),
});
