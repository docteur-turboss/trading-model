import { normalizeError } from "@trading-model/contracts/errors";
import { isObject } from "@trading-model/contracts/wire/primitives";
import { z } from "zod";

/** Environment variables read by the address manager. */
export interface AddressManagerEnv {
	DNS_NAME_MAP?: Record<string, string>;
}

export const AddressManagerEnvSchema = z.object({
	APP_VERSION: z.string().default("1.0.0"),
	SERVICE_NAME: z.string().min(1),
	INSTANCE_ID: z.string().min(1),

	DNS_NAME_MAP: z
		.string()
		.default("{}")
		.transform((val, ctx) => {
			try {
				const parsed: unknown = JSON.parse(val);
				if (isObject(parsed)) {
					return parsed as Record<string, string>;
				}
				ctx.addIssue({ code: "custom", message: "must be a JSON object" });
			} catch (err) {
				ctx.addIssue({
					code: "custom",
					message: `invalid JSON: ${normalizeError(err).message}`,
				});
			}
			return z.NEVER;
		}),
});
