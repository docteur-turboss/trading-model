import { BusEnvSchema } from "@trading-model/messaging-client/create-bus-client";
import { MIN_DECISION_BARS } from "@trading-model/model-runtime/replay";
import { RedisEnvSchema } from "@trading-model/persistence/redis-env";
import { BaseEnvSchema } from "@trading-model/runtime-http/config/env";
import { featureFlag } from "@trading-model/runtime-http/config/feature-flags";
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
	/** Same values as risk-execution (`config:check`): the per-order caps a gap is split under. */
	RISK_INSTRUMENTS: z
		.string()
		.min(2)
		.default('{"BTCUSDT":{"maxQuantity":0.01}}'),
	RISK_LIMITS_JSON: z.string().default("{}"),
	DECISION_WINDOW_BARS: z.coerce
		.number()
		.int()
		.min(MIN_DECISION_BARS)
		.default(500),
	/** Send intents only on the bars the model was trained to decide on (ADR-0087 §4). */
	FEATURE_TRAINED_DECISION_BARS: featureFlag(false),
	/** The promoted `allocator.default` decides its assets from the hierarchy target weights (ADR-0076 §8); needs Redis for the drawdown peak. */
	FEATURE_HIERARCHY_DECISIONS: featureFlag(false),
};

export const ENV = validateEnv(
	BaseEnvSchema.extend(BusEnvSchema.shape)
		.extend(RedisEnvSchema.shape)
		.extend(DECISION_CONSUMER_ENV_SHAPE)
);
