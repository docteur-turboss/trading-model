import type { EventEnumMap } from "@trading-model/contracts/event-map";
import type { QueryEnvelope } from "@trading-model/primitives/pagination";
import type {
	CorrelationId,
	InstanceId,
	MessageId,
	ServiceId,
	Topic,
} from "@trading-model/primitives/primitives";
import type { Filter } from "mongodb";

export interface AuditEventDocument {
	receivedAt: Date;
	ttl: Date;
	dataHash: string;
	previousHash: string;
	chainSequence: number;
	metadata: {
		topic: Topic;
		eventType: EventEnumMap | string;
		publisher: ServiceId;
		instanceId: InstanceId;
		messageId: MessageId;
		correlationId?: CorrelationId;
	};
	payload: unknown;
}

export const METADATA_FIELDS = {
	topic: "metadata.topic",
	publisher: "metadata.publisher",
	correlationId: "metadata.correlationId",
	messageId: "metadata.messageId",
} as const;

export interface AuditEventQuery
	extends Pick<QueryEnvelope, "limit" | "dateRange"> {
	/** Filters of `GET /events`; an absent field does not filter. */
	topic?: Topic;
	publisher?: ServiceId;
	correlationId?: CorrelationId;
	/** Keyset cursor: only events with a `chainSequence` below it. */
	before?: number;
	/** `true` adds the count (`total`); default: no count. */
	withTotal?: boolean;
}

export function buildAuditEventFilter(
	query: AuditEventQuery
): Filter<AuditEventDocument> {
	const filter: Filter<AuditEventDocument> = {};

	for (const field of ["topic", "publisher", "correlationId"] as const) {
		if (query[field]) {
			filter[METADATA_FIELDS[field]] = query[field];
		}
	}
	if (query.dateRange) {
		const { start, end } = query.dateRange;
		filter.receivedAt = {
			...(start ? { $gte: start } : {}),
			...(end ? { $lte: end } : {}),
		};
	}

	return filter;
}
