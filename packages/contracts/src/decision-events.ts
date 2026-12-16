import { z } from "zod";

/** Events decision-consumer publishes for the audit chain (ADR-0087 §2). */
export enum DecisionEvent {
	/** The decision consumer started deciding with a promoted model. */
	PromotionLoaded = "decision.promotion.loaded",
}

export const DECISION_EVENT_VALIDATORS = {
	[DecisionEvent.PromotionLoaded]: z.object({
		eventId: z.string().min(1).optional(),
		symbol: z.string().min(1),
		version: z.string().min(1),
		sha256: z.string().regex(/^[0-9a-f]{64}$/),
	}),
};
