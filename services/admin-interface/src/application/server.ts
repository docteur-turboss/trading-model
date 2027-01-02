import { join } from "node:path";
import { AdminEvent } from "@trading-model/contracts/admin-events";
import { createServiceBusClient } from "@trading-model/messaging-client/create-bus-client";
import { ServiceId } from "@trading-model/primitives/primitives";
import { metricsHandler } from "@trading-model/runtime-http/metrics-handler";
import { svidReadinessCheck } from "@trading-model/runtime-http/readiness";
import { createServiceServer } from "@trading-model/runtime-http/service-server-factory";
import type { Application } from "express";
import { createAccessGuard } from "../adapters/inbound/access-guard";
import { createAlertsRouter } from "../adapters/inbound/alerts-router";
import { createAuditActions } from "../adapters/inbound/audit-actions";
import { createStaticRouter } from "../adapters/inbound/static-router";
import { createTasksRouter } from "../adapters/inbound/tasks-router";
import {
	createAlertmanagerAlerts,
	loadAlertTexts,
} from "../adapters/outbound/alertmanager-alerts";
import { createGithubAnswer } from "../adapters/outbound/github-answer";
import { createGithubTasks } from "../adapters/outbound/github-tasks";
import { createLokiLogs } from "../adapters/outbound/loki-logs";
import { createPrometheusHistory } from "../adapters/outbound/prometheus-history";
import { ENV } from "../config/env";

/** Built on first use: the bus journal in Redis (ADR-0073), as ACL user `admin-interface`. */
let bus: ReturnType<typeof createServiceBusClient> | undefined;

/** `/metrics` answers without identity; everything mounted after the guard needs the owner's token. */
export function mountRoutes(app: Application) {
	app.get("/metrics", metricsHandler);
	app.use(
		createAccessGuard({
			issuer: ENV.CF_ACCESS_ISSUER,
			audience: ENV.CF_ACCESS_AUDIENCE,
			email: ENV.CF_ACCESS_EMAIL,
		})
	);
	app.use(
		createAuditActions((event) => {
			bus ??= createServiceBusClient(ENV);
			return bus.publish(AdminEvent.ActionRecorded, event);
		}, ENV.CF_ACCESS_EMAIL)
	);
	const tasks = createGithubTasks({
		token: ENV.GITHUB_READ_TOKEN,
		repository: ENV.GITHUB_REPOSITORY,
		ttlMs: ENV.TASKS_CACHE_SECONDS * 1000,
	});
	const answer = createGithubAnswer({
		token: ENV.GITHUB_WRITE_TOKEN,
		repository: ENV.GITHUB_REPOSITORY,
		isListed: async (number) => {
			const list = await tasks.get();
			return (
				list.configured &&
				list.groups.decide.some((task) => task.number === number)
			);
		},
	});
	app.use(createTasksRouter(tasks, answer));
	// Copied into the image by the Dockerfile; the process runs from /app.
	const texts = loadAlertTexts(join(process.cwd(), "alert-texts.yml"));
	app.use(
		createAlertsRouter(
			createAlertmanagerAlerts({ url: ENV.ALERTMANAGER_URL, texts }),
			createLokiLogs({ url: ENV.LOKI_URL }),
			createPrometheusHistory({ url: ENV.PROMETHEUS_URL, texts })
		)
	);
	app.use("/", createStaticRouter());
}

export function createServer() {
	return createServiceServer({
		env: ENV,
		serviceId: ServiceId.of("admin-interface"),
		routes: mountRoutes,
		readiness: [svidReadinessCheck(ENV)],
	});
}
