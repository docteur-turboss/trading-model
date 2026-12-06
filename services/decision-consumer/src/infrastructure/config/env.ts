import { AddressManagerEnvSchema } from "@trading-model/messaging-client/config/address-manager-env";
import { MIN_DECISION_BARS } from "@trading-model/model-runtime/replay";
import { RedisEnvSchema } from "@trading-model/persistence/redis-env";
import { BaseEnvSchema } from "@trading-model/runtime-http/config/env";
import { validateEnv } from "@trading-model/runtime-http/config/validate-env";
import { z } from "zod";

const DECISION_CONSUMER_ENV_SHAPE = {
	/** Model artifacts of the trainer, mounted read-only (ADR-0022, ADR-0089). */
	TRAINER_MODEL_DIR: z.string().min(1).default("/data/checkpoints/models"),
	/** Models promoted by hand, `symbol@version` separated by commas (ADR-0087 §2). Empty: nothing decides. */
	PROMOTED_MODELS: z.string().default(""),
	/** Pass over the promoted models, which decides once per closed bar. */
	DECISION_TICK_MS: z.coerce.number().int().positive().default(10_000),
	/** Same value as risk-execution: orders are sized on the capital its limits are shares of. */
	RISK_ALLOCATED_CAPITAL: z.coerce.number().positive().default(10_000),
	/** Same value as risk-execution's `orderNotionalPct`: one order never exceeds it. */
	RISK_ORDER_NOTIONAL_PCT: z.coerce.number().positive().max(0.1).default(0.05),
	/** Bars of the window a decision is computed on. */
	DECISION_WINDOW_BARS: z.coerce
		.number()
		.int()
		.min(MIN_DECISION_BARS)
		.default(500),
};

export const ENV = validateEnv(
	BaseEnvSchema.extend(AddressManagerEnvSchema.shape)
		.extend(RedisEnvSchema.shape)
		.extend(DECISION_CONSUMER_ENV_SHAPE)
);
