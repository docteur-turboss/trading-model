import {
	TrainingEvent,
	type TrainingModelPublishedPayload,
} from "@trading-model/contracts/training-events";
import { TradingSymbol } from "@trading-model/primitives/primitives";
import { z } from "zod";

/** RL hyperparameters: one shape for the bus event and the trainer HTTP API. */
export const RlParamsSchema = z.object({
	gamma: z.number(),
	learningRate: z.number(),
	epsilonStart: z.number(),
	epsilonMin: z.number(),
	epsilonDecay: z.number(),
});

export const TRAINING_EVENT_VALIDATORS = {
	[TrainingEvent.ModelPublished]: z.object({
		symbol: z.string().min(1).transform(TradingSymbol.of),
		generation: z.number(),
		fitness: z.number(),
		sharpe: z.number(),
		avgPnl: z.number(),
		maxDrawdown: z.number().min(0),
		evaluatedOn: z.enum(["validation", "test"]),
		agentId: z.string(),
		// Optional: a trader-trainer of the previous release (3.1.0-rc.1) publishes without them (expand, ADR-0061).
		version: z.string().min(1).optional(),
		sha256: z
			.string()
			.regex(/^[0-9a-f]{64}$/)
			.optional(),
		admissible: z.boolean().optional(),
		minSharpe: z.number().optional(),
		role: z.enum(["asset", "analyst", "sector", "allocator"]).optional(),
		gaControl: z.object({
			populationSize: z.number(),
			elitismFraction: z.number(),
			survivorFraction: z.number(),
			episodesPerIndividual: z.number(),
			selectionType: z.string(),
			fitnessType: z.string(),
		}),
		network: z.object({
			inputDim: z.number(),
			outputDim: z.number(),
			hiddenLayers: z.array(
				z.object({ neurons: z.number(), activation: z.string() })
			),
		}),
		rl: RlParamsSchema,
	}) satisfies z.ZodType<
		Omit<TrainingModelPublishedPayload, "version" | "sha256"> &
			Partial<Pick<TrainingModelPublishedPayload, "version" | "sha256">>,
		unknown
	>,
};
