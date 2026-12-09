import { configurationError } from "@trading-model/contracts/errors";
import type { z } from "zod";
import { logger } from "../logger";

/** Parses `process.env` with the schema; throws a ConfigurationError when it fails. */
export function validateEnv<TSchema extends z.ZodType>(
	schema: TSchema
): z.infer<TSchema> {
	const parsed = schema.safeParse(process.env);
	if (!parsed.success) {
		// Flat path/message pairs: the log sanitizer redacts whole values under secret-looking keys (AUTH_TOKENS), which would hide the reason.
		const issues = parsed.error.issues.map(({ path, message }) => ({
			path: path.join("."),
			message,
		}));
		logger.error("Invalid environment configuration", { issues });
		throw configurationError("Environment validation failed", {
			cause: parsed.error,
		});
	}
	return parsed.data;
}
