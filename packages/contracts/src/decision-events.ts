/** Events decision-consumer publishes for the audit chain (ADR-0087 §2). */
export enum DecisionEvent {
	/** The decision consumer started deciding with a promoted model. */
	PromotionLoaded = "decision.promotion.loaded",
	/** Topic of the same event before #3959: still published by N-1, remove next release (ADR-0061 §1). */
	LegacyPromotionLoaded = "risk.promotion.loaded",
}
