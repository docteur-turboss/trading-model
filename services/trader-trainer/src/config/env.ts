import { AssetType } from "@trading-model/contracts/wire/signals";
import { BusEnvSchema } from "@trading-model/messaging-client/create-bus-client";
import { SIGNAL_KEY_PATTERN } from "@trading-model/model-runtime/features/signal-features";
import { RedisEnvSchema } from "@trading-model/persistence/redis-env";
import { parseCommaSeparated } from "@trading-model/primitives/comma-separated";
import { BaseEnvSchema } from "@trading-model/runtime-http/config/env";
import { featureFlag } from "@trading-model/runtime-http/config/feature-flags";
import { validateEnv } from "@trading-model/runtime-http/config/validate-env";
import { z } from "zod";
import { FitnessType } from "../domain/genetic-algorithm/genome-control";

const COST_RATE = z.number().min(0).max(0.1);
/** Overrides of `DEFAULT_ASSET_COSTS`, by asset type. */
const AssetCosts = z.partialRecord(
	AssetType,
	z.strictObject({ feeRate: COST_RATE, executionCostRate: COST_RATE }).partial()
);

const TRAINER_ENV_SHAPE = {
	TRAINER_SYMBOLS: z.string().default("BTCUSDT,ETHUSDT"),
	/** `ASSET:type` pairs (`AAPL:equity,AGG:bond`): registry assets trained on daily bars rebuilt from their market signals (ADR-0083). Empty: none. */
	TRAINER_ASSETS: z.string().default(""),
	/** JSON `{"equity":{"feeRate":0.0005,"executionCostRate":0.0005}}`: costs of the daily assets by type, over the defaults of ADR-0083. */
	TRAINER_ASSET_COSTS: z
		.string()
		.default("{}")
		.transform((json, ctx) => {
			try {
				return JSON.parse(json);
			} catch {
				ctx.addIssue({
					code: "custom",
					message: "TRAINER_ASSET_COSTS: not JSON",
				});
				return z.NEVER;
			}
		})
		.pipe(AssetCosts),
	/** `SYMBOL:ASSET` pairs (`BTCUSDT:BTC,ETHUSDT:ETH`): the registry asset whose signals a session reads. Empty: none (ADR-0036). */
	TRAINER_SYMBOL_ASSETS: z.string().default(""),
	/** `SUBJECT:dimension:metric` list (`BTC:social:pageviews`): the signals fed to the network as value, age and confidence inputs (ADR-0081). Used only with FEATURE_SIGNAL_INPUTS. */
	TRAINER_SIGNAL_FEATURES: z
		.string()
		.default("")
		.refine(
			(csv) =>
				parseCommaSeparated(csv).every((key) => SIGNAL_KEY_PATTERN.test(key)),
			"TRAINER_SIGNAL_FEATURES: each key must be SUBJECT:dimension:metric"
		),
	/** Feature flag (ADR-0039): false keeps the network input at the market values. */
	FEATURE_SIGNAL_INPUTS: featureFlag(false),
	/** Feature flag (ADR-0039, ADR-0099): true adds the 5m / 15m / 1h candle and order book input groups. */
	FEATURE_MARKET_INPUT_GROUPS: featureFlag(false),
	/** Feature flag (ADR-0039, ADR-0082): true lets the GA evolve a mask over the input groups; false: no mask, training unchanged. */
	FEATURE_INPUT_MASK_GENE: featureFlag(false),
	/** ADR-0082: true keeps the candle group active in every evolved mask; read only with FEATURE_INPUT_MASK_GENE. */
	TRAINER_INPUT_MASK_PROTECT_CANDLE: featureFlag(false),
	/** Feature flag (ADR-0039, ADR-0076 step 1): true trains all the symbols in one session, hidden layers shared, one head per symbol; false: one session per symbol. */
	FEATURE_SHARED_TRUNK: featureFlag(false),
	/** Feature flag (ADR-0039, ADR-0076 step 4): true also trains and publishes the class-predicting analyst `analyst.<symbol>` after each symbol session; false: sessions unchanged. */
	FEATURE_SECTOR_MANAGER: featureFlag(false),
	/** Feature flag (ADR-0039, #4185): with FEATURE_SECTOR_MANAGER, true makes the analysts emit a signal vector; false: class distribution. */
	FEATURE_ANALYST_SIGNAL_VECTOR: featureFlag(false),
	/** Feature flag (ADR-0039, ADR-0076 step 5): true also trains and publishes `allocator.default` over the latest manager of each sector once 2 sectors have one; false: sessions unchanged. */
	FEATURE_ALLOCATOR: featureFlag(false),
	/** Feature flag (ADR-0039, ADR-0076 §8): true lets the allocator learn bounded leverage and a short hedge; read only with FEATURE_ALLOCATOR. */
	FEATURE_ALLOCATOR_LEVERAGE: featureFlag(false),
	/** Feature flag (ADR-0039, ADR-0076 §5, #4186): true lets the allocator learn `priceMove`, `volumeMultiple` and `topK`, so only the `topK` strongest asset events change target on a bar; read only with FEATURE_ALLOCATOR. */
	FEATURE_ALLOCATOR_EVENTS: featureFlag(false),
	/** ADR-0076 step 1: symbols each generation trains on, in [1, number of symbols]; 0: max(1, floor(N / 3)); read only with FEATURE_SHARED_TRUNK. */
	TRAINER_SHARED_TRUNK_SYMBOLS_PER_GENERATION: z.coerce
		.number()
		.int()
		.min(0)
		.default(0),
	/** Model artifacts (ADR-0022): on the checkpoint volume shared by the replicas. */
	TRAINER_MODEL_DIR: z.string().min(1).default("/data/checkpoints/models"),
	TRAINER_MODEL_RETENTION: z.coerce.number().int().min(1).default(20),
	/** Same list as decision-consumer (`symbol@version,…`, ADR-0087 §2): these versions are never pruned. */
	PROMOTED_MODELS: z.string().default(""),
	TRAINER_DATA_WINDOW: z.coerce.number().int().positive().default(145000),
	TRAINER_VALIDATION_SPLIT: z.coerce.number().gt(0).lt(1).default(0.15),
	/** Newest fraction never used by training nor selection; published metrics come from it (ADR-0068). */
	TRAINER_TEST_SPLIT: z.coerce.number().gt(0).lt(1).default(0.3),
	/** Max 2: from 3 folds the weights carried between generations were trained on a later validation fold (issue #4790). */
	TRAINER_WALK_FORWARD_FOLDS: z.coerce.number().int().min(1).max(2).default(1),
	TRAINER_GENERATIONS: z.coerce.number().int().positive().default(50),
	TRAINER_POPULATION_SIZE: z.coerce.number().int().positive().default(20),
	TRAINER_TIME_BUDGET_MS: z.coerce.number().int().positive().default(900000),
	/** Time between two training sessions (4 h: a full retrain per hour was wasted CPU; 20 models then cover 80 h). Keep well above TRAINER_TIME_BUDGET_MS. */
	TRAINER_INTERVAL_MS: z.coerce.number().int().positive().default(14400000),
	/** Newest candle older than this: the symbol is not trained (15 min, like MarketDataStale). */
	TRAINER_MAX_DATA_AGE_MS: z.coerce.number().int().positive().default(900000),
	/** At least 10: the risk ratios and the drawdown need several episodes. */
	TRAINER_EPISODES_PER_INDIVIDUAL: z.coerce
		.number()
		.int()
		.positive()
		.default(10),
	/** Scalar fitness of the GA (ADR-0025). */
	TRAINER_FITNESS_TYPE: z.enum(FitnessType).default(FitnessType.TotalPnl),
	/** Feature flag (ADR-0039, fitness override): false forces `total_pnl` whatever TRAINER_FITNESS_TYPE says. */
	FEATURE_RISK_ADJUSTED_FITNESS: featureFlag(true),
	/** Feature flag (ADR-0039): true lets the GA choose the action space (partial order sizes). */
	FEATURE_ACTION_SPACE_GENE: featureFlag(false),
	/** Feature flag (ADR-0039): true bounds the evolved depth and width (ADR-0076 §4). */
	FEATURE_TOPOLOGY_GENES: featureFlag(false),
	/** Feature flag (ADR-0039): true evolves and trains one encoder per input group (vector size, depth, width; ADR-0076 step 2). */
	FEATURE_SHARED_ENCODERS: featureFlag(false),
	/** Feature flag (ADR-0039): true makes the agent decide on market events, not every bar (ADR-0076 §5). */
	FEATURE_EVENT_DRIVEN_DECISIONS: featureFlag(false),
	/** Feature flag (ADR-0039): with the previous one, event decisions read a bounded history (ADR-0076 §5). */
	FEATURE_ANCHORED_EVENT_DECISIONS: featureFlag(false),
	/** Feature flag (ADR-0039): with FEATURE_EVENT_DRIVEN_DECISIONS, adds the book imbalance, large trade and moving average cross detectors (genes read with FEATURE_MARKET_INPUT_GROUPS). */
	FEATURE_EXTRA_EVENT_DETECTORS: featureFlag(false),
	/** Show the agent its position; false to measure what it is worth (ADR-0025). */
	TRAINER_OBSERVE_POSITION: z.stringbool().default(true),
	/** Added to the default PRNG seeds: same value + same data = same run (A/B measures, ADR-0030). */
	TRAINER_SEED_OFFSET: z.coerce.number().int().default(0),
} satisfies Record<string, z.ZodTypeAny>;

export const TRADER_TRAINER_ENV_SCHEMA = BaseEnvSchema.merge(BusEnvSchema)
	.extend(RedisEnvSchema.shape)
	.extend(TRAINER_ENV_SHAPE);

export const ENV = validateEnv(TRADER_TRAINER_ENV_SCHEMA);
