import { randomUUID } from "node:crypto";
import { DeliveryMode } from "@trading-model/contracts/delivery-mode";
import { RiskEvent } from "@trading-model/contracts/risk-events";
import type BusClient from "@trading-model/messaging-client";
import { MessageMetadataBuilder } from "@trading-model/messaging-client";
import { createServiceBusClient } from "@trading-model/messaging-client/create-message-manager";
import {
	InstanceId,
	ServiceId,
	Topic,
} from "@trading-model/primitives/primitives";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import { type PendingRiskEvent, RiskOutbox } from "../application/risk-outbox";
import type { StatePort } from "../domain/ports";
import { ENV } from "../infrastructure/config/env";
import { RISK_OUTBOX_DROPPED, RISK_OUTBOX_PENDING } from "./metrics";

/** Domain events that go on the bus; the others (`broker.error`, ...) stay in the log. */
const BUS_EVENTS: Record<string, RiskEvent> = {
	"order.transition": RiskEvent.OrderTransitioned,
	"kill_switch.engaged": RiskEvent.KillSwitchEngaged,
	"kill_switch.rearmed": RiskEvent.KillSwitchRearmed,
};

/** Built on first use: the bus journal in Redis (ADR-0073), with the service's ACL user. */
let bus: BusClient | undefined;

async function _send({
	topic,
	fields,
	messageId,
}: PendingRiskEvent): Promise<void> {
	const metadata = new MessageMetadataBuilder(Topic.of(topic), topic, {
		instanceId: InstanceId.of(ENV.INSTANCE_ID),
		serviceName: ServiceId.of(ServiceInstanceName.RiskExecutionService),
	})
		.setDelivery({ mode: DeliveryMode.AtLeastOnce, requireSubscriber: true })
		.toJSON();
	bus ??= createServiceBusClient(ENV);
	await bus.publish(fields, { ...metadata, messageId });
}

/** Wires the outbox to the bus, the metrics and its file, then replays what a previous run kept. */
export async function createRiskOutbox(
	store: StatePort<PendingRiskEvent[]>,
	onDropped: () => void
): Promise<RiskOutbox> {
	const outbox = new RiskOutbox({
		store,
		send: _send,
		setPending: (depth) => RISK_OUTBOX_PENDING.set(depth),
		onDropped: () => {
			RISK_OUTBOX_DROPPED.inc();
			onDropped();
		},
	});
	await outbox.init();
	return outbox;
}

/**
 * Publishes an order or kill switch event for the audit chain (ADR-0064 §3).
 * Never throws; a refused event is kept by the outbox and replayed with the
 * same `messageId` and `eventId`, so a copy accepted before a timeout can be told apart.
 */
export function publishRiskEvent(
	outbox: RiskOutbox,
	event: string,
	fields: Record<string, unknown>
): void {
	const topic = BUS_EVENTS[event];
	if (topic) {
		outbox.publish({ topic, fields: { ...fields, eventId: randomUUID() } });
	}
}
