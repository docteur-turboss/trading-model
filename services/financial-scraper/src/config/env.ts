import { parseCommaSeparated } from "@trading-model/primitives/comma-separated";
import { BaseEnvSchema } from "@trading-model/runtime-http/config/env";
import { validateEnv } from "@trading-model/runtime-http/config/validate-env";
import cron from "node-cron";
import { z } from "zod";
import { TRADE_WINDOW_MINUTES } from "../adapters/outbound/binance/binance-data-fetcher";
import { SYMBOL_PATTERN } from "../domain/market-data.types";

const TRADE_WINDOW_MS = TRADE_WINDOW_MINUTES * 60_000;

/** Longest gap between the next 10 runs of a cron expression. */
function longestGapMs(expression: string): number {
	const task = cron.createTask(expression, () => undefined);
	const runs = task.getNextRuns(10).map((date) => date.getTime());
	return Math.max(...runs.slice(1).map((time, index) => time - runs[index]));
}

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
		)
		.refine(
			(value) =>
				!cron.validate(value) || longestGapMs(value) <= TRADE_WINDOW_MS,
			`SCRAPE_INTERVAL must fire at least every ${TRADE_WINDOW_MINUTES} minutes: the trade window is fixed, a longer gap leaves minutes without trade bars`
		),
	SIGNAL_COLLECTION_ENABLED: z
		.string()
		.default("true")
		.transform((value) => value === "true" || value === "1"),
	SIGNAL_CONTACT_EMAIL: z.string().trim().default(""),
	SIGNAL_NON_COMMERCIAL_ACCEPTED: z.string().trim().default(""),
}).superRefine((env, ctx) => {
	if (
		env.NODE_ENV === "production" &&
		!env.BINANCE_BASE_URL.startsWith("https://") &&
		new URL(env.BINANCE_BASE_URL).hostname.includes(".")
	) {
		ctx.addIssue({
			code: "custom",
			path: ["BINANCE_BASE_URL"],
			message: "BINANCE_BASE_URL must be https:// in production",
		});
	}
	if (
		env.NODE_ENV === "production" &&
		new URL(env.BINANCE_BASE_URL).hostname.endsWith("binance.vision")
	) {
		ctx.addIssue({
			code: "custom",
			path: ["BINANCE_BASE_URL"],
			message:
				"binance.vision is refused in production: its Dataset Terms (CC BY-NC-SA 4.0, §4.2) forbid live trading (ADR-0026)",
		});
	}
});

export const ENV = validateEnv(FINANCIAL_SCRAPER_ENV_SCHEMA);
