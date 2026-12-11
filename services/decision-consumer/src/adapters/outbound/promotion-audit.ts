import { DecisionEvent } from "@trading-model/contracts/decision-events";
import { DeliveryMode } from "@trading-model/contracts/delivery-mode";
import type BusClient from "@trading-model/messaging-client";
import { MessageMetadataBuilder } from "@trading-model/messaging-client";
import {
	type InstanceId,
	ServiceId,
	Topic,
} from "@trading-model/primitives/primitives";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import type { PromotedModel } from "../../domain/decision";

/**
 * Publishes `decision.promotion.loaded` for the audit chain (ADR-0027, ADR-0087 §2).
 * Goes through the bus journal in Redis (ADR-0073). A refusal throws, and the caller does not decide.
 */
export class PromotionAudit {
	constructor(
		private readonly _messages: BusClient,
		private readonly _instanceId: InstanceId
	) {}

	async promotionLoaded(
		fields: PromotedModel & { sha256: string }
	): Promise<void> {
		const metadata = new MessageMetadataBuilder(
			Topic.of(DecisionEvent.PromotionLoaded),
			DecisionEvent.PromotionLoaded,
			{
				instanceId: this._instanceId,
				serviceName: ServiceId.of(ServiceInstanceName.DecisionConsumerService),
			}
		)
			.setDelivery({
				mode: DeliveryMode.AtLeastOnce,
				requireSubscriber: true,
			})
			.toJSON();
		await this._messages.publish(fields, metadata);
	}
}
