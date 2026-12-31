import { BusEnvSchema } from "@trading-model/messaging-client/create-bus-client";
import { RedisEnvSchema } from "@trading-model/persistence/redis-env";
import { BaseEnvSchema } from "@trading-model/runtime-http/config/env";
import { validateEnv } from "@trading-model/runtime-http/config/validate-env";
import { z } from "zod";

export const ENV = validateEnv(
	BaseEnvSchema.extend(BusEnvSchema.shape)
		.extend(RedisEnvSchema.shape)
		.extend({
			/** Read-only GitHub token (issues and pull requests); unset: the tasks answer "not configured". */
			GITHUB_READ_TOKEN: z.string().optional(),
			/** GitHub token limited to the issues of the repository (read and write): answers a decision; unset: no answer can be sent. */
			GITHUB_WRITE_TOKEN: z.string().optional(),
			GITHUB_REPOSITORY: z.string().default("docteur-turboss/trading-model"),
			/** Cloudflare Access: team domain, application audience and the only allowed address. Any one missing: everybody is refused. */
			CF_ACCESS_ISSUER: z.string().optional(),
			CF_ACCESS_AUDIENCE: z.string().optional(),
			CF_ACCESS_EMAIL: z.string().optional(),
			/** Alertmanager read by `GET /api/alerts` (read only). */
			ALERTMANAGER_URL: z.url().default("http://alertmanager:9093"),
			/** Loki read by `GET /api/alerts/:fingerprint/logs` (read only). */
			LOKI_URL: z.url().default("http://loki:3100"),
			/** Prometheus read by `GET /api/alerts/history` (read only). */
			PROMETHEUS_URL: z.url().default("http://prometheus:9090"),
			TASKS_CACHE_SECONDS: z.coerce.number().int().positive().default(180),
		})
);
