import BusClient from "@trading-model/messaging-client";
import { busJournalFromEnv } from "@trading-model/messaging-client/create-message-manager";
import type { DeliveredMessage } from "@trading-model/messaging-client/messages.controller";
import { InstanceId } from "@trading-model/primitives/primitives";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import { logger } from "@trading-model/runtime-http/logger";
import { auditedTopics } from "./audited-topics";
import { ENV } from "./env";

export async function createBusClient(
	handle: (message: DeliveredMessage) => Promise<void>
): Promise<{
	brokerMessage: BusClient;
}> {
	const journal = busJournalFromEnv(ENV);
	const brokerMessage = new BusClient({
		journal,
		instanceId: InstanceId.of(ENV.INSTANCE_ID),
		serviceName: ServiceInstanceName.AuditLoggerService,
	});
	const allTopics = auditedTopics();
	await brokerMessage.subscribe(allTopics, handle);
	logger.info("Subscribed to audited topics", {
		context: { topicCount: allTopics.length },
	});
	return { brokerMessage };
}
