import type { EventEnumMap } from "@trading-model/contracts/event-map";
import {
	CorrelationId,
	InstanceId,
	MessageId,
	ServiceId,
	Topic,
} from "@trading-model/primitives/primitives";
import { BSON } from "mongodb";
import { MS_PER_DAY } from "../../../domain/audit-chain";
import type { AuditEventDocument } from "./audit-repository";

/** A message as the bus delivers it: only the topic is guaranteed. */
export interface DeliveredEnvelope {
	metadata: {
		topic: string;
		eventType?: EventEnumMap;
		messageId?: string;
		correlationId?: string;
		emittedAt?: string | number;
		publisher?: { serviceName?: string; instanceId?: string };
	};
	payload?: unknown;
}

export function buildAuditDocument(
	{ metadata, payload }: DeliveredEnvelope,
	ttlDays: number
): AuditEventDocument {
	// A shared "unknown" would hit the unique index and drop every later event.
	if (!metadata.messageId) {
		throw new Error(`Audit event on ${metadata.topic} has no messageId`);
	}
	// No schema validates emittedAt: an unreadable one would be stored as 1970.
	const emittedAt = new Date(metadata.emittedAt || Number.NaN);
	const document: AuditEventDocument = {
		receivedAt: Number.isNaN(emittedAt.getTime()) ? new Date() : emittedAt,
		ttl: new Date(Date.now() + ttlDays * MS_PER_DAY),
		dataHash: "",
		previousHash: "",
		chainSequence: 0,
		metadata: {
			topic: Topic.of(metadata.topic),
			// Without an event type the topic is stored as is.
			eventType: metadata.eventType ?? metadata.topic,
			publisher: ServiceId.of(metadata.publisher?.serviceName ?? "unknown"),
			instanceId: InstanceId.of(metadata.publisher?.instanceId ?? "unknown"),
			messageId: MessageId.of(metadata.messageId),
			correlationId: metadata.correlationId
				? CorrelationId.of(metadata.correlationId)
				: undefined,
		},
		payload,
	};
	// The hash must cover what a read returns, and BSON does not keep everything
	// (a lone UTF-16 surrogate comes back as U+FFFD).
	return BSON.deserialize(
		BSON.serialize(document, { ignoreUndefined: true })
	) as AuditEventDocument;
}
