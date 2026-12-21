import { parseCommaSeparated } from "@trading-model/primitives/comma-separated";
import { BaseEnvSchema } from "@trading-model/runtime-http/config/env";
import { weakSecretReason } from "@trading-model/runtime-http/config/secret-strength";
import { validateEnv } from "@trading-model/runtime-http/config/validate-env";
import { logger } from "@trading-model/runtime-http/logger";
import { z } from "zod";

import { isPseudonymName, parseApiKey } from "../shared/api-keys";

const API_GATEWAY_ENV_SHAPE = {
	RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60000),
	RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),
	AUTH_TOKENS: z.string().default(""),
	PROXY_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),
	/** Larger upstream answers are cut and answered 502 (ADR-0054). 8 MiB. */
	PROXY_MAX_RESPONSE_BYTES: z.coerce
		.number()
		.int()
		.positive()
		.default(8 * 1024 * 1024),
	/** Proxied requests in flight at once; past it the gateway answers 503 (buffered answers bound the memory). */
	PROXY_MAX_CONCURRENT: z.coerce.number().int().positive().default(16),
} satisfies Record<string, z.ZodTypeAny>;

const API_GATEWAY_ENV_SCHEMA = BaseEnvSchema.extend(
	API_GATEWAY_ENV_SHAPE
).superRefine((data, ctx) => {
	const refuse = (path: string, message: string) =>
		ctx.addIssue({ code: "custom", message, path: [path] });
	const production = data.NODE_ENV === "production";
	const entries = parseCommaSeparated(data.AUTH_TOKENS);
	for (const entry of entries) {
		const key = parseApiKey(entry);
		if ("error" in key) {
			refuse(
				"AUTH_TOKENS",
				`AUTH_TOKENS: ${key.error} (format name:scope1+scope2:secret, ADR-0059)`
			);
			continue;
		}
		if (!isPseudonymName(key.name)) {
			logger.warn(
				`AUTH_TOKENS: key name "${key.name}" should match (op|svc)-[a-z0-9-]{1,32}; old form accepted for now`
			);
		}
		const weak = ["development", "test"].includes(data.NODE_ENV)
			? undefined
			: weakSecretReason(key.secret);
		if (weak) {
			refuse("AUTH_TOKENS", `AUTH_TOKENS: key "${key.name}" secret ${weak}`);
		}
	}
	if (production && entries.length === 0) {
		refuse("AUTH_TOKENS", "AUTH_TOKENS cannot be empty in production");
	}
});

export const ENV = validateEnv(API_GATEWAY_ENV_SCHEMA);
