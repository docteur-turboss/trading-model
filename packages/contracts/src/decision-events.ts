import { z } from "zod";

/** Events decision-consumer publishes for the audit chain (ADR-0087 §2). */
export enum DecisionEvent {
	/** The decision consumer started deciding with a promoted model. */
	PromotionLoaded = "decision.promotion.loaded",
	/** Topic of the same event before #3959: still published by N-1, remove next release (ADR-0061 §1). */
	LegacyPromotionLoaded = "risk.promotion.loaded",
}

const PROMOTION_LOADED = z.object({
	eventId: z.string().min(1).optional(),
	symbol: z.string().min(1),
	version: z.string().min(1),
	sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export const DECISION_EVENT_VALIDATORS = {
	[DecisionEvent.PromotionLoaded]: PROMOTION_LOADED,
	[DecisionEvent.LegacyPromotionLoaded]: PROMOTION_LOADED,
};
