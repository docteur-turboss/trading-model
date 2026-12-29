import { ServiceId } from "@trading-model/primitives/primitives";
import { svidReadinessCheck } from "@trading-model/runtime-http/readiness";
import { createServiceServer } from "@trading-model/runtime-http/service-server-factory";
import { createStaticRouter } from "../adapters/inbound/static-router";
import { ENV } from "../config/env";

export function createServer() {
	return createServiceServer({
		env: ENV,
		serviceId: ServiceId.of("admin-interface"),
		routes: (app) => app.use("/", createStaticRouter()),
		readiness: [svidReadinessCheck(ENV)],
	});
}
