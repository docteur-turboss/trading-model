import { ServiceId } from "@trading-model/primitives/primitives";
import { metricsHandler } from "@trading-model/runtime-http/metrics-handler";
import { svidReadinessCheck } from "@trading-model/runtime-http/readiness";
import { createServiceServer } from "@trading-model/runtime-http/service-server-factory";
import { createAlertsRouter } from "../adapters/inbound/alerts-router";
import { createStaticRouter } from "../adapters/inbound/static-router";
import { createTasksRouter } from "../adapters/inbound/tasks-router";
import { createAlertmanagerAlerts } from "../adapters/outbound/alertmanager-alerts";
import { createGithubTasks } from "../adapters/outbound/github-tasks";
import { createLokiLogs } from "../adapters/outbound/loki-logs";
import { ENV } from "../config/env";

export function createServer() {
	return createServiceServer({
		env: ENV,
		serviceId: ServiceId.of("admin-interface"),
		routes: (app) => {
			app.get("/metrics", metricsHandler);
			app.use(
				createTasksRouter(
					createGithubTasks({
						token: ENV.GITHUB_READ_TOKEN,
						repository: ENV.GITHUB_REPOSITORY,
						ttlMs: ENV.TASKS_CACHE_SECONDS * 1000,
					})
				)
			);
			app.use(
				createAlertsRouter(
					createAlertmanagerAlerts({ url: ENV.ALERTMANAGER_URL }),
					createLokiLogs({ url: ENV.LOKI_URL })
				)
			);
			app.use("/", createStaticRouter());
		},
		readiness: [svidReadinessCheck(ENV)],
	});
}
