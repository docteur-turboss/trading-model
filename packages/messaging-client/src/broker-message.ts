import {
	DlqEvent,
	type DlqEventMap,
	isDlqEventTopic,
} from "@trading-model/contracts/dlq-events";
import { normalizeError } from "@trading-model/contracts/errors";
import type { EventEnumMap } from "@trading-model/contracts/event-map";
import { getLogger } from "@trading-model/contracts/logger-registry";
import type {
	CorrelationId,
	InstanceId,
	MessageId,
} from "@trading-model/primitives/primitives";
import { ServiceId, Topic } from "@trading-model/primitives/primitives";
import type { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import { BusConsumer } from "./bus/consumer";
import { DeadStreams } from "./bus/dead-streams";
import { publishToBus } from "./bus/publisher";
import type { RedisMessageJournal } from "./bus/redis-journal";
import { type DeliveredMessage, deliverToHandler } from "./messages.controller";
import { deadLetterError } from "./shared/errors";

export interface PublishOptions {
	messageId?: MessageId;
	/** Shared by the messages of one logical flow. */
	correlationId?: CorrelationId;
	/** Id of the message that caused this one. */
	causationId?: CorrelationId;
	/** Refuse the publish instead of dropping it when the topic has no subscriber. */
	requireSubscriber?: boolean;
}

/** Publishes and subscribes to messages through the bus in Redis (ADR-0073). */
export default class BusClient {
	private _consumer?: BusConsumer;

	constructor(
		private readonly _deps: {
			journal: RedisMessageJournal;
			instanceId: InstanceId;
			serviceName: ServiceInstanceName;
			/** Handlers running at once per topic (default 100). */
			concurrency?: number;
		}
	) {}

	/** Consumes the specified event topics in this process, each message through `handle`. */
	async subscribe(
		topics: readonly EventEnumMap[],
		handle: (message: DeliveredMessage, signal?: AbortSignal) => Promise<void>
	): Promise<void> {
		const { journal, serviceName, concurrency } = this._deps;
		await this._consumer?.stop();
		this._consumer = new BusConsumer({
			journal,
			deadStreams: new DeadStreams(journal),
			service: serviceName,
			concurrency,
			handle: async ({ metadata, payload }, signal) => {
				if (!(await deliverToHandler({ metadata, payload }, handle, signal))) {
					throw deadLetterError("Invalid payload format", {
						reason: "REJECTED_BY_SUBSCRIBER",
					});
				}
			},
			onDeadLetter: (group, _message, reason, deadId) =>
				this._publishDeadLetterEvent(group.topic, reason, deadId),
		});
		void this._startConsumer(this._consumer, [...topics]);
	}

	/**
	 * Not awaited: until Redis knows this service's ACL user (a rollout applies Redis after the services),
	 * the groups cannot be created, and the service must still start and serve its HTTP routes.
	 */
	private async _startConsumer(
		consumer: BusConsumer,
		topics: readonly string[]
	): Promise<void> {
		while (this._consumer === consumer) {
			try {
				await consumer.start(topics);
				return;
			} catch (err) {
				getLogger().error("Bus consumer not started, retrying", {
					context: { error: normalizeError(err).message },
				});
				await new Promise((resolve) => setTimeout(resolve, 5000).unref());
			}
		}
	}

	/** The audit trail records each dead letter (a dead DLQ event does not publish another: it would loop). */
	private _publishDeadLetterEvent(
		topic: string,
		reason: string,
		entryId: string
	): void {
		if (isDlqEventTopic(topic)) {
			return;
		}
		const event: DlqEventMap[DlqEvent.EntryAdded] = {
			entryId,
			topic,
			reason,
			actor: null,
		};
		void this.publish(DlqEvent.EntryAdded, event).catch((err: unknown) =>
			getLogger().error("Dead-letter event not published", {
				context: { topic, entryId, error: normalizeError(err).message },
			})
		);
	}

	async stop(): Promise<void> {
		await this._consumer?.stop();
		this._consumer = undefined;
	}

	/** Publishes a message on `topic` as this service; resolves once the entry is durable. */
	publish(
		topic: EventEnumMap,
		payload: unknown,
		{ requireSubscriber, ...ids }: PublishOptions = {}
	): Promise<void> {
		return publishToBus(this._deps.journal, payload, {
			eventType: topic,
			topic: Topic.of(topic),
			schemaVersion: "1.0.0",
			publisher: {
				instanceId: this._deps.instanceId,
				serviceName: ServiceId.of(this._deps.serviceName),
			},
			...ids,
			...(requireSubscriber && { delivery: { requireSubscriber } }),
		});
	}
}
