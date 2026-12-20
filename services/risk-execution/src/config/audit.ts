import { randomUUID } from "node:crypto";
import { RiskEvent } from "@trading-model/contracts/risk-events";
import type BusClient from "@trading-model/messaging-client";
import { createServiceBusClient } from "@trading-model/messaging-client/create-bus-client";
import { getBusCorrelationId } from "@trading-model/runtime-http/correlation-id";
import { type PendingRiskEvent, RiskOutbox } from "../application/risk-outbox";
import type { StatePort } from "../domain/ports";
import { ENV } from "./env";
import { RISK_OUTBOX_DROPPED, RISK_OUTBOX_PENDING } from "./metrics";

/** Domain events that go on the bus; the others (`broker.error`, ...) stay in the log. */
const BUS_EVENTS: Record<string, RiskEvent> = {
	"order.transition": RiskEvent.OrderTransitioned,
	"kill_switch.engaged": RiskEvent.KillSwitchEngaged,
	"kill_switch.rearmed": RiskEvent.KillSwitchRearmed,
	"kill_switch.rearm_refused": RiskEvent.KillSwitchRearmRefused,
	"limits.loaded": RiskEvent.LimitsLoaded,
};

/** Built on first use: the bus journal in Redis (ADR-0073), with the service's ACL user. */
let bus: BusClient | undefined;

/**
 * Topics with their own queue and file: a bus that refuses them (no group or ACL
 * yet, or a rollback to N-1, ADR-0040) never holds back orders or the kill switch.
 */
const SIDE_TOPICS = new Set<RiskEvent>([
	RiskEvent.KillSwitchRearmRefused,
	RiskEvent.LimitsLoaded,
]);

async function _send({
	topic,
	fields,
	messageId,
	correlationId,
}: PendingRiskEvent): Promise<void> {
	bus ??= createServiceBusClient(ENV);
	await bus.publish(topic, fields, {
		messageId,
		correlationId,
		requireSubscriber: true,
	});
}

/** Wires the two outboxes to the bus, the metrics and their files, then replays what a previous run kept. */
export async function createRiskOutbox(
	store: StatePort<PendingRiskEvent[]>,
	sideStore: StatePort<PendingRiskEvent[]>,
	onDropped: () => void
) {
	const depths = [0, 0];
	const queue = (file: StatePort<PendingRiskEvent[]>, index: number) =>
		new RiskOutbox({
			store: file,
			send: _send,
			setPending: (depth) => {
				depths[index] = depth;
				RISK_OUTBOX_PENDING.set(depths[0] + depths[1]);
			},
			onDropped: () => {
				RISK_OUTBOX_DROPPED.inc();
				onDropped();
			},
		});
	const main = queue(store, 0);
	const side = queue(sideStore, 1);
	await main.init();
	await side.init();
	return {
		publish: (entry: PendingRiskEvent): void =>
			(SIDE_TOPICS.has(entry.topic) ? side : main).publish(entry),
		replay: () => Promise.all([main.replay(), side.replay()]),
		flushed: () =>
			Promise.all([main.flushed(), side.flushed()]).then(() => undefined),
		idle: () => Promise.all([main.idle(), side.idle()]).then(() => undefined),
	};
}

/**
 * Publishes an order, kill switch or limits event for the audit chain (ADR-0064 §3).
 * Never throws; a refused event is kept by the outbox and replayed with the
 * same `messageId` and `eventId`, so a copy accepted before a timeout can be told apart.
 */
export function publishRiskEvent(
	outbox: Pick<RiskOutbox, "publish">,
	event: string,
	fields: Record<string, unknown>
): void {
	const topic = BUS_EVENTS[event];
	if (topic) {
		outbox.publish({
			topic,
			fields: { ...fields, eventId: randomUUID() },
			correlationId: getBusCorrelationId(),
		});
	}
}
