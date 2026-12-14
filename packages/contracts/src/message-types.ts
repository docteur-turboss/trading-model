import type {
	CorrelationId,
	MessageId,
	Topic,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";
import type { ServiceIdentity } from "@trading-model/primitives/service-identity";
import type { EventEnumMap } from "./event-map";

export type { ServiceIdentity };

export interface DeliveryType {
	/** Refuse the publish instead of dropping it when the topic has no subscriber. */
	requireSubscriber?: boolean;
}

/** Message envelope: business payload plus delivery and tracing metadata. */
export interface Message<TData = unknown> {
	metadata: MessageMetadata;
	payload: TData;
}

export interface MessageMetadata {
	/** Shared by the messages of one logical flow. */
	correlationId?: CorrelationId;
	schemaVersion: "1.0.0";
	/** Id of the message that caused this one. */
	causationId?: CorrelationId;
	messageId?: MessageId;
	eventType: EventEnumMap;
	emittedAt?: UnixTimestamp;
	topic: Topic;
	publisher: ServiceIdentity;
	delivery?: DeliveryType;
	/**
	 * W3C Trace Context of the publish: the delivery, sent later from the
	 * journal, continues this trace. Absent when the publisher does not trace.
	 */
	traceparent?: string;
}
