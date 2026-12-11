import { parseCommaSeparated } from "@trading-model/primitives/comma-separated";
import { BaseEnvSchema } from "@trading-model/runtime-http/config/env";
import { validateEnv } from "@trading-model/runtime-http/config/validate-env";
import cron from "node-cron";
import { z } from "zod";
import { SYMBOL_PATTERN } from "../domain/market-data.types";

/** Each variable is documented in docs/deployment/ENV.md. */
const FINANCIAL_SCRAPER_ENV_SCHEMA = BaseEnvSchema.extend({
	SERVICE_NAME: z.string().min(1),
	INSTANCE_ID: z.string().min(1),
	/** Public market data only: no Binance account or API key (ADR-0026). */
	BINANCE_BASE_URL: z.url().default("https://api.binance.com"),
	/** CSV list (`BTCUSDT,ETHUSDT`, the TRAINER_SYMBOLS format); an invalid symbol fails startup, never disables collection silently. */
	SYMBOLS_TO_TRACK: z
		.string()
		.default("")
		.transform(parseCommaSeparated)
		.pipe(
			z.array(
				z
					.string()
					.regex(
						SYMBOL_PATTERN,
						"expected uppercase alphanumerics, e.g. BTCUSDT"
					)
			)
		)
		.transform((symbols) => [...new Set(symbols)]),
	SCRAPE_INTERVAL: z
		.string()
		.default("*/1 * * * *")
		.refine(
			(value) => cron.validate(value),
			"SCRAPE_INTERVAL is not a valid cron expression"
		),
	SCRAPE_SCHEDULER_ENABLED: z
		.string()
		.default("true")
		.transform((value) => value === "true" || value === "1"),
	SIGNAL_COLLECTION_ENABLED: z
		.string()
		.default("true")
		.transform((value) => value === "true" || value === "1"),
	SIGNAL_CONTACT_EMAIL: z.string().trim().default(""),
	SIGNAL_NON_COMMERCIAL_ACCEPTED: z.string().trim().default(""),
	COLLECTOR_LEASE_NAME: z.string().trim().default(""),
}).superRefine((env, ctx) => {
	if (
		env.NODE_ENV === "production" &&
		new URL(env.BINANCE_BASE_URL).hostname.endsWith("binance.vision")
	) {
		ctx.addIssue({
			code: "custom",
			path: ["BINANCE_BASE_URL"],
			message:
				"binance.vision is refused in production: its Dataset Terms (CC BY-NC-SA 4.0, §4.2) forbid live trading (ADR-0077)",
		});
	}
});

export const ENV = validateEnv(FINANCIAL_SCRAPER_ENV_SCHEMA);
