import { RlParamsSchema } from "@trading-model/contracts/training-events";
import { brand } from "@trading-model/contracts/wire/brand";
import {
	MODEL_SYMBOL_PATTERN,
	MODEL_VERSION_PATTERN,
} from "@trading-model/model-runtime/model-artifact-reader";
import {
	ModelManifestSchema,
	ModelMetricsSchema,
} from "@trading-model/model-runtime/model-manifest";
import { TradingSymbol } from "@trading-model/primitives/primitives";
import {
	defineRoute,
	ErrorResponse,
} from "@trading-model/runtime-http/api-route/api-route";
import { z } from "zod";

/**
 * HTTP API of trader-trainer (ADR-0021): what the trainer has learnt, and
 * the model artifacts it keeps (ADR-0022). Each entry mounts its route
 * (`routes.ts`), validates its input and documents it in the OpenAPI.
 * Successful JSON responses are wrapped in `{ data }`. No route sends weights:
 * readers mount the artifact volume (ADR-0089).
 */

/** Everything needed to rebuild and deploy the best agent of a symbol. */
const BestAgentSummary = z.object({
	id: z.string(),
	generation: z.number().int(),
	fitness: z.number(),
	/** Sharpe of the bar-by-bar evaluation PnL, annualised (ADR-0025). */
	sharpe: z.number(),
	/** Mean final PnL of the evaluation episodes. */
	avgPnl: z.number(),
	/** Largest fall of the cumulative bar-by-bar evaluation PnL, >= 0. */
	maxDrawdown: z.number().nonnegative(),
	evaluatedOn: z.enum(["validation", "test"]),
	gaControl: z.object({
		populationSize: z.number().int(),
		elitismFraction: z.number(),
		survivorFraction: z.number(),
		episodesPerIndividual: z.number().int(),
		selectionType: z.string(),
		fitnessType: z.string(),
	}),
	network: z.object({
		inputDim: z.number().int(),
		outputDim: z.number().int(),
		actions: z.array(z.string()).optional(),
		hiddenLayers: z.array(
			z.object({ neurons: z.number().int(), activation: z.string() })
		),
	}),
	rl: RlParamsSchema,
});

const SHA256 = z.string().regex(/^[0-9a-f]{64}$/);

/** A stored version of a model, without its manifest body. */
const ModelSummary = z.object({
	symbol: z.string(),
	version: z.string(),
	createdAt: z.iso.datetime(),
	/** sha256 of the weights file: check a download against it. */
	sha256: SHA256,
	metrics: ModelMetricsSchema,
});

const MODEL_SYMBOL = z.string().regex(MODEL_SYMBOL_PATTERN);
const MODEL = z.object({
	symbol: MODEL_SYMBOL,
	version: z.string().regex(MODEL_VERSION_PATTERN),
});

const AgentOfSymbol = z.object({
	symbol: z.string(),
	agent: BestAgentSummary,
	training: z.boolean(),
	generation: z.number().int(),
});

/** Before the first training, `symbol` is "" and `generation` 0. */
const TrainerState = {
	training: z.boolean(),
	symbol: z.string(),
	generation: z.number().int(),
};

/** Where the training stands; all null before the first one. Added to the status (ADR-0061). */
const TrainingProgress = {
	stage: z.enum(["asset", "analyst", "sector", "allocator"]).nullable(),
	sector: z.string().nullable(),
	bestScore: z.number().nullable(),
	startedAt: z.iso.datetime().nullable(),
	/** null while a training runs. */
	endedAt: z.iso.datetime().nullable(),
};

export const TRAINER_API = {
	bestAgent: defineRoute({
		method: "GET",
		path: "/v1/best-agent",
		summary: "Best agent of the last trained symbol",
		responses: {
			200: z.object({
				data: z.object({ agent: BestAgentSummary, ...TrainerState }),
			}),
			404: ErrorResponse,
		},
	}),
	trainingStatus: defineRoute({
		method: "GET",
		path: "/v1/training-status",
		summary:
			"Whether a training runs: symbol, generation, stage, sector, best score, start and end",
		responses: {
			200: z.object({
				data: z.object({ ...TrainerState, ...TrainingProgress }),
			}),
		},
	}),
	trainingAgents: defineRoute({
		method: "GET",
		path: "/v1/training-agents",
		summary: "Best agent of every trained symbol",
		responses: {
			200: z.object({
				data: z.object({
					agents: z.array(AgentOfSymbol),
					training: z.boolean(),
					currentSymbol: z.string(),
				}),
			}),
		},
	}),
	trainingAgent: defineRoute({
		method: "GET",
		path: "/v1/training-agents/:symbol",
		summary: "Best agent of a symbol, with its latest stored model",
		params: z.object({
			symbol: z.string().min(1).transform(brand(TradingSymbol.of)),
		}),
		responses: {
			200: z.object({
				data: AgentOfSymbol.extend({
					/** Latest stored artifact of the symbol (`null` if none was written). */
					model: ModelSummary.nullable(),
				}),
			}),
			400: ErrorResponse,
			404: ErrorResponse,
		},
	}),
	listModels: defineRoute({
		method: "GET",
		path: "/v1/models/:symbol",
		summary: "Stored model versions of a symbol, newest first",
		params: z.object({ symbol: MODEL_SYMBOL }),
		responses: {
			200: z.object({ data: z.array(ModelSummary) }),
			400: ErrorResponse,
		},
	}),
	getModel: defineRoute({
		method: "GET",
		path: "/v1/models/:symbol/:version",
		summary: "Manifest of a model version (everything but the weights)",
		params: MODEL,
		responses: {
			200: z.object({ data: ModelManifestSchema }),
			400: ErrorResponse,
			404: ErrorResponse,
		},
	}),
	getAllocation: defineRoute({
		method: "GET",
		path: "/v1/models/:symbol/:version/allocation",
		summary:
			"Shares of an allocator version, bar by bar, on its validation segment",
		params: MODEL,
		responses: {
			200: z.object({
				data: z.object({
					segment: z.literal("validation"),
					from: z.number().int(),
					to: z.number().int(),
					timestamps: z.array(z.number().int()),
					shares: z.array(z.array(z.number())),
				}),
			}),
			400: ErrorResponse,
			404: ErrorResponse,
		},
	}),
	getPortfolio: defineRoute({
		method: "GET",
		path: "/v1/models/:symbol/:version/portfolio",
		summary:
			"Simulated portfolio of an allocator version on its validation segment (ADR-0066): value, gains, losses, worst fall, last shares per sector, value per bar",
		params: MODEL,
		responses: {
			200: z.object({
				data: z.object({
					segment: z.literal("validation"),
					from: z.number().int(),
					to: z.number().int(),
					/** Value at the end of the segment, 1 = its start. */
					value: z.number(),
					gains: z.number().nonnegative(),
					losses: z.number().max(0),
					/** Worst peak-to-trough fall, 0 to 1. */
					maxDrawdown: z.number().min(0).max(1),
					/** Shares of the last bar: sectors in order, then the hedge when leveraged. */
					shares: z.array(z.number()),
					timestamps: z.array(z.number().int()),
					equity: z.array(z.number()),
				}),
			}),
			400: ErrorResponse,
			404: ErrorResponse,
		},
	}),
} as const;
