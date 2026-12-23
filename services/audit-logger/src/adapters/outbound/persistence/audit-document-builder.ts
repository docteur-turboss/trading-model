import type { EventEnumMap } from "@trading-model/contracts/event-map";
import { deadLetterError } from "@trading-model/messaging-client/shared/errors";
import {
	CorrelationId,
	InstanceId,
	MessageId,
	ServiceId,
	Topic,
} from "@trading-model/primitives/primitives";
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

/** VARCHAR(255) of the metadata columns (migration 017). */
const MAX_FIELD = 255;

/**
 * The string as MySQL stores it: a lone UTF-16 surrogate becomes U+FFFD in
 * UTF-8, so the hash covers what a read returns.
 */
function stored(value: string, field: string): string {
	const text = Buffer.from(value).toString();
	// VARCHAR counts code points, not UTF-16 units.
	if ([...text].length > MAX_FIELD) {
		throw deadLetterError(
			`Audit event ${field} exceeds ${MAX_FIELD} characters`
		);
	}
	return text;
}

export function buildAuditDocument(
	{ metadata, payload }: DeliveredEnvelope,
	ttlDays: number
): AuditEventDocument {
	// A shared "unknown" would hit the unique index and drop every later event.
	if (!metadata.messageId) {
		throw deadLetterError(`Audit event on ${metadata.topic} has no messageId`);
	}
	// No schema validates emittedAt: an unreadable one would be stored as 1970.
	const emittedAt = new Date(metadata.emittedAt || Number.NaN);
	return {
		receivedAt: Number.isNaN(emittedAt.getTime()) ? new Date() : emittedAt,
		ttl: new Date(Date.now() + ttlDays * MS_PER_DAY),
		dataHash: "",
		previousHash: "",
		chainSequence: 0,
		metadata: {
			topic: Topic.of(stored(metadata.topic, "topic")),
			// Without an event type the topic is stored as is.
			eventType: stored(metadata.eventType ?? metadata.topic, "eventType"),
			publisher: ServiceId.of(
				stored(metadata.publisher?.serviceName ?? "unknown", "publisher")
			),
			instanceId: InstanceId.of(
				stored(metadata.publisher?.instanceId ?? "unknown", "instanceId")
			),
			messageId: MessageId.of(stored(metadata.messageId, "messageId")),
			...(metadata.correlationId
				? {
						correlationId: CorrelationId.of(
							stored(metadata.correlationId, "correlationId")
						),
					}
				: {}),
		},
		// Stored as JSON text: the hash covers what JSON.parse gives back.
		payload:
			payload === undefined ? undefined : JSON.parse(JSON.stringify(payload)),
	};
}
