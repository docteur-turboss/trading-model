import { TradingSymbol } from "@trading-model/primitives/primitives";
import { z } from "zod";

export enum TrainingEvent {
	ModelPublished = "training.model.published",
}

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
		/** Fitness of `gaControl.fitnessType` on the wallet PnL (ADR-0025). */
		fitness: z.number(),
		/** Annualised Sharpe of the bar-by-bar evaluation PnL (ADR-0025). */
		sharpe: z.number(),
		/** Mean final PnL of the evaluation episodes. */
		avgPnl: z.number(),
		/** Largest fall of the cumulative bar-by-bar evaluation PnL of the agent (ADR-0022). */
		maxDrawdown: z.number().min(0),
		/** Segment the metrics were measured on; "test" since metricsVersion 6 (ADR-0068). */
		evaluatedOn: z.enum(["validation", "test"]),
		agentId: z.string(),
		// Optional: a trader-trainer of the previous release (3.1.0-rc.1) publishes without them (expand, ADR-0061).
		/** `<UTC stamp>-<12 hex of sha256>`; with `symbol` the idempotency key of consumers (ADR-0049 §1.1). */
		version: z.string().min(1).optional(),
		/** sha256 of the stored weights, to verify them on download (ADR-0049 §1.2). */
		sha256: z
			.string()
			.regex(/^[0-9a-f]{64}$/)
			.optional(),
		/** Meets the ADR-0030 criteria on the test segment (ADR-0069): eligible, not promoted. */
		admissible: z.boolean().optional(),
		/** Sharpe threshold that verdict was held to, attempt penalty included (ADR-0030). */
		minSharpe: z.number().optional(),
		/** ADR-0076 §7: `analyst` = class outputs, never actions; `encoder` = a shared immutable encoder (`encoder.<group>`); absent = an asset model. */
		role: z
			.enum(["asset", "analyst", "sector", "allocator", "encoder"])
			.optional(),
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
	}),
};
