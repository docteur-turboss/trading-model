import { RiskEvent } from "@trading-model/contracts/risk-events";
import type BusClient from "@trading-model/messaging-client";
import type { PromotedModel } from "../../domain/decision";

/**
 * Publishes `risk.promotion.loaded` for the audit chain (ADR-0027, ADR-0087 §2).
 * Goes through the bus journal in Redis (ADR-0073). A refusal throws, and the caller does not decide.
 */
export class PromotionAudit {
	constructor(private readonly _messages: BusClient) {}

	async promotionLoaded(
		fields: PromotedModel & { sha256: string }
	): Promise<void> {
		await this._messages.publish(RiskEvent.PromotionLoaded, fields, {
			requireSubscriber: true,
		});
	}
}
