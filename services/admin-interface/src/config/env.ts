import { BaseEnvSchema } from "@trading-model/runtime-http/config/env";
import { validateEnv } from "@trading-model/runtime-http/config/validate-env";
import { z } from "zod";

export const ENV = validateEnv(
	BaseEnvSchema.extend({
		/** Read-only GitHub token (issues and pull requests); unset: the tasks answer "not configured". */
		GITHUB_READ_TOKEN: z.string().optional(),
		GITHUB_REPOSITORY: z.string().default("docteur-turboss/trading-model"),
		/** Alertmanager read by `GET /api/alerts` (read only). */
		ALERTMANAGER_URL: z.url().default("http://alertmanager:9093"),
		/** Loki read by `GET /api/alerts/:fingerprint/logs` (read only). */
		LOKI_URL: z.url().default("http://loki:3100"),
		TASKS_CACHE_SECONDS: z.coerce.number().int().positive().default(180),
	})
);
