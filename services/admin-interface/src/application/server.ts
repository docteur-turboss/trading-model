import { ServiceId } from "@trading-model/primitives/primitives";
import { metricsHandler } from "@trading-model/runtime-http/metrics-handler";
import { svidReadinessCheck } from "@trading-model/runtime-http/readiness";
import { createServiceServer } from "@trading-model/runtime-http/service-server-factory";
import { createAccessGuard } from "../adapters/inbound/access-guard";
import { createStaticRouter } from "../adapters/inbound/static-router";
import { createTasksRouter } from "../adapters/inbound/tasks-router";
import { createGithubTasks } from "../adapters/outbound/github-tasks";
import { ENV } from "../config/env";

export function createServer() {
	return createServiceServer({
		env: ENV,
		serviceId: ServiceId.of("admin-interface"),
		routes: (app) => {
			app.get("/metrics", metricsHandler);
			app.use(
				createAccessGuard({
					issuer: ENV.CF_ACCESS_ISSUER,
					audience: ENV.CF_ACCESS_AUDIENCE,
					email: ENV.CF_ACCESS_EMAIL,
				})
			);
			app.use(
				createTasksRouter(
					createGithubTasks({
						token: ENV.GITHUB_READ_TOKEN,
						repository: ENV.GITHUB_REPOSITORY,
						ttlMs: ENV.TASKS_CACHE_SECONDS * 1000,
					})
				)
			);
			app.use("/", createStaticRouter());
		},
		readiness: [svidReadinessCheck(ENV)],
	});
}
