import type {
	DlqEvent,
	DlqEventMap,
} from "@trading-model/contracts/dlq-events";
import BusClient from "@trading-model/messaging-client";
import { DeadStreams } from "@trading-model/messaging-client/bus/dead-streams";
import { busJournalFromEnv } from "@trading-model/messaging-client/create-message-manager";
import { InstanceId } from "@trading-model/primitives/primitives";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import { ENV } from "./env";

/** The bus of the operator CLI: dead streams and the `dlq.*` publisher, over the service's Redis settings. */
export function openDlqCli() {
	const journal = busJournalFromEnv(ENV);
	const bus = new BusClient({
		journal,
		instanceId: InstanceId.of(ENV.INSTANCE_ID),
		serviceName: ServiceInstanceName.AuditLoggerService,
	});
	return {
		streams: new DeadStreams(journal),
		publish: <TEvent extends DlqEvent>(
			event: TEvent,
			payload: DlqEventMap[TEvent]
		) => bus.publish(event, payload, { requireSubscriber: true }),
	};
}
