import { DecisionEvent } from "@trading-model/contracts/decision-events";
import type BusClient from "@trading-model/messaging-client";
import { getBusCorrelationId } from "@trading-model/runtime-http/correlation-id";
import type { PromotedModel } from "../../domain/decision";

/**
 * Publishes `decision.promotion.loaded` for the audit chain (ADR-0027, ADR-0087 §2).
 * Goes through the bus journal in Redis (ADR-0073). A refusal throws, and the caller does not decide.
 */
export class PromotionAudit {
	constructor(private readonly _messages: BusClient) {}

	async promotionLoaded(
		fields: PromotedModel & { sha256: string }
	): Promise<void> {
		await this._messages.publish(DecisionEvent.PromotionLoaded, fields, {
			correlationId: getBusCorrelationId(),
			requireSubscriber: true,
		});
	}
}
