import { DeliveryMode } from "@trading-model/contracts/delivery-mode";
import type {
	DlqEvent,
	DlqEventMap,
} from "@trading-model/contracts/dlq-events";
import { MessageMetadataBuilder } from "@trading-model/messaging-client";
import { DeadStreams } from "@trading-model/messaging-client/bus/dead-streams";
import { publishToBus } from "@trading-model/messaging-client/bus/publisher";
import { busJournalFromEnv } from "@trading-model/messaging-client/create-message-manager";
import {
	InstanceId,
	ServiceId,
	Topic,
} from "@trading-model/primitives/primitives";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import { ENV } from "../infrastructure/config/env";

/** The bus of the operator CLI: dead streams and the `dlq.*` publisher, over the service's Redis settings. */
export function openDlqCli() {
	const journal = busJournalFromEnv(ENV);
	const streams = new DeadStreams(journal);
	return {
		streams,
		publish: <TEvent extends DlqEvent>(
			event: TEvent,
			payload: DlqEventMap[TEvent]
		) =>
			publishToBus(
				journal,
				payload,
				new MessageMetadataBuilder(Topic.of(event), event, {
					instanceId: InstanceId.of(ENV.INSTANCE_ID),
					serviceName: ServiceId.of(ServiceInstanceName.AuditLoggerService),
				})
					.setDelivery({
						mode: DeliveryMode.AtLeastOnce,
						requireSubscriber: true,
					})
					.toJSON()
			),
	};
}
