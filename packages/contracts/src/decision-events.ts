import { z } from "zod";

/** Events decision-consumer publishes for the audit chain (ADR-0087 §2). */
export enum DecisionEvent {
	/** The decision consumer started deciding with a promoted model. */
	PromotionLoaded = "decision.promotion.loaded",
	/** The allocator decided a bar: sector shares, asset shares and cash, with or without an order. */
	AllocationDecided = "decision.allocation.decided",
}

const share = z.object({ symbol: z.string().min(1), share: z.number() });

export const DECISION_EVENT_VALIDATORS = {
	[DecisionEvent.PromotionLoaded]: z.object({
		eventId: z.string().min(1).optional(),
		symbol: z.string().min(1),
		version: z.string().min(1),
		sha256: z.string().regex(/^[0-9a-f]{64}$/),
	}),
	[DecisionEvent.AllocationDecided]: z.object({
		symbol: z.string().min(1),
		version: z.string().min(1),
		/** Open time of the decided candle (ms). */
		bar: z.number().int(),
		/** Share of each sector (and `hedge`) on the previous bar and on this one. */
		sectors: z.array(
			z.object({
				symbol: z.string().min(1),
				before: z.number(),
				after: z.number(),
			})
		),
		/** Target share of each asset; `reason` set when no order went out for it. */
		assets: z.array(share.extend({ reason: z.string().min(1).optional() })),
		/** 1 minus the asset shares. */
		cash: z.number(),
		/**
		 * View of each analyst on the bar: a vector analyst's score in [-1, 1], else its class
		 * index from the lowest; `confidence`, the share it gives that view (not its accuracy).
		 */
		analysts: z.array(
			z.object({
				sector: z.string().min(1),
				symbol: z.string().min(1),
				output: z.enum(["distribution", "vector"]),
				view: z.number(),
				confidence: z.number().min(0).max(1),
				/** Bars ahead the view is about. */
				horizon: z.number().int().positive().optional(),
				/** Open time of the candle the analyst read (ms). */
				bar: z.number().int(),
			})
		),
	}),
};

/** Payload of `decision.allocation.decided`. */
export type AllocationDecided = z.infer<
	(typeof DECISION_EVENT_VALIDATORS)[DecisionEvent.AllocationDecided]
>;
