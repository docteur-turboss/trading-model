import { BaseEnvSchema } from "@trading-model/runtime-http/config/env";
import { validateEnv } from "@trading-model/runtime-http/config/validate-env";
import cron from "node-cron";
import { z } from "zod";
import { SYMBOL_PATTERN } from "../domain/market-data.types";

/**
 * Parses SYMBOLS_TO_TRACK as a JSON array (`["BTCUSDT","ETHUSDT"]`) or a CSV
 * list (`BTCUSDT,ETHUSDT`, the TRAINER_SYMBOLS format). A malformed value is a
 * validation error: it must never silently disable market data collection.
 */
function _parseSymbols(value: string): string[] | string {
	const trimmed = value.trim();
	if (trimmed === "") {
		return [];
	}
	let symbols: unknown[];
	if (trimmed.startsWith("[")) {
		// biome-ignore lint/plugin: the parse error is returned as the validation message
		try {
			symbols = JSON.parse(trimmed);
		} catch {
			return `SYMBOLS_TO_TRACK is not a valid JSON array: ${value}`;
		}
	} else {
		symbols = trimmed.split(",").map((symbol) => symbol.trim());
	}
	const invalid = symbols.filter(
		(symbol) => typeof symbol !== "string" || !SYMBOL_PATTERN.test(symbol)
	);
	if (invalid.length > 0) {
		return `SYMBOLS_TO_TRACK contains invalid symbols ${JSON.stringify(invalid)} (expected uppercase alphanumerics, e.g. BTCUSDT)`;
	}
	return [...new Set(symbols as string[])];
}

/** Each variable is documented in docs/deployment/ENV.md. */
const FINANCIAL_SCRAPER_ENV_SCHEMA = BaseEnvSchema.extend({
	SERVICE_NAME: z.string().min(1),
	INSTANCE_ID: z.string().min(1),
	/** Public market data only: no Binance account or API key (ADR-0026). */
	BINANCE_BASE_URL: z.url().default("https://api.binance.com"),
	SYMBOLS_TO_TRACK: z
		.string()
		.default("[]")
		.transform((value, ctx) => {
			const result = _parseSymbols(value);
			if (typeof result === "string") {
				ctx.addIssue({ code: "custom", message: result });
				return z.NEVER;
			}
			return result;
		}),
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
