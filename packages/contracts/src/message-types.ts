/**
 * Canonical message envelope contracts. Single source of truth for type-safe
 * messaging types shared across all services. No runtime logic.
 */

import type {
	CorrelationId,
	DurationMs,
	MessageId,
	Topic,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";
import type { ServiceIdentity } from "@trading-model/primitives/service-identity";
import type { DeliveryMode } from "./delivery-mode";
import type { EventEnumMap } from "./event-map";

export type { ServiceIdentity };

export interface DeliveryType {
	mode: DeliveryMode;
	ttl?: DurationMs;
	/**
	 * Refuse the publish (503) instead of dropping it when the topic has no
	 * subscriber: for a publisher that sends the message again until it is
	 * accepted (the candle publish cursor of financial-scraper).
	 */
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
