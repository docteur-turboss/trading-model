import { BusEnvSchema } from "@trading-model/messaging-client/create-bus-client";
import { RedisEnvSchema } from "@trading-model/persistence/redis-env";
import { BaseEnvSchema } from "@trading-model/runtime-http/config/env";
import { featureFlag } from "@trading-model/runtime-http/config/feature-flags";
import { validateEnv } from "@trading-model/runtime-http/config/validate-env";
import { z } from "zod";

const RISK_EXECUTION_ENV_SHAPE = {
	/** `paper` unless the production overlay says otherwise (ADR-0064 §6). */
	EXECUTION_MODE: z.enum(["paper", "live"]).default("paper"),
	/** The deployment, which NODE_ENV does not tell: every K8s environment runs NODE_ENV=production. */
	DEPLOYMENT_ENV: z
		.enum(["development", "ci", "staging", "production"])
		.default("development"),
	/** Live broker keys: only the production Secret holds them; never set in paper mode. */
	BROKER_API_KEY: z.string().min(1).optional(),
	BROKER_API_SECRET: z.string().min(1).optional(),
	/** Model artifacts of the trainer, mounted read-only (ADR-0022, ADR-0089). */
	TRAINER_MODEL_DIR: z.string().min(1).default("/data/checkpoints/models"),
	/** Directory of the durable state (a PVC in K8s): kill switch, orders, paper ledger. */
	RISK_STATE_DIR: z.string().min(1).default("/data/risk-execution"),
	RISK_ALLOCATED_CAPITAL: z.coerce.number().positive().default(10_000),
	RISK_INSTRUMENTS: z
		.string()
		.min(2)
		.default('{"BTCUSDT":{"maxQuantity":0.01}}'),
	/** Other caps of ADR-0064 §2, a JSON object of RiskLimits overrides (at or below their hard ceiling). */
	RISK_LIMITS_JSON: z.string().default("{}"),
	/** ADR-0076 §8: false (default) ignores `maxLeverage`, `maxHedgeFraction` and `hedgeSymbol`: spot only. */
	FEATURE_ALLOCATOR_LEVERAGE: featureFlag(false),
	/** The API key name allowed to re-arm after the drawdown stop: the gateway shape (api-gateway `api-keys.ts`), duplicated since services never depend on each other (ADR-0015). */
	RISK_OWNER_ACTOR: z
		.string()
		.regex(/^(op-[0-9]{2,4}|svc-[a-z0-9-]{1,32})$/)
		.default("op-02"),
	RISK_TICK_MS: z.coerce.number().int().positive().default(10_000),
};

export const ENV = validateEnv(
	BaseEnvSchema.extend(BusEnvSchema.shape)
		.extend(RedisEnvSchema.shape)
		.extend(RISK_EXECUTION_ENV_SHAPE)
);
