import type { EventEnumMap } from "@trading-model/contracts/event-map";
import type { QueryEnvelope } from "@trading-model/primitives/pagination";
import type {
	CorrelationId,
	InstanceId,
	MessageId,
	ServiceId,
	Topic,
} from "@trading-model/primitives/primitives";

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

export interface AuditEventQuery
	extends Pick<QueryEnvelope, "limit" | "dateRange"> {
	/** Filters of `GET /events`; an absent field does not filter. */
	topic?: Topic;
	publisher?: ServiceId;
	correlationId?: CorrelationId;
	/** Pseudonym `op-NN` of `payload.actor` (index `idx_audit_events_actor`). */
	actor?: string;
	/** Keyset cursor: only events with a `chainSequence` below it. */
	before?: number;
	/** `true` adds the count (`total`); default: no count. */
	withTotal?: boolean;
}

/** SQL conditions (joined by AND) and their values. */
export interface SqlFilter {
	conditions: string[];
	values: unknown[];
}

const COLUMNS = {
	topic: "topic",
	publisher: "publisher",
	correlationId: "correlation_id",
	actor: "actor",
} as const;

export function buildAuditEventFilter(query: AuditEventQuery): SqlFilter {
	const filter: SqlFilter = { conditions: [], values: [] };
	const add = (condition: string, value: unknown) => {
		filter.conditions.push(condition);
		filter.values.push(value);
	};
	for (const field of [
		"topic",
		"publisher",
		"correlationId",
		"actor",
	] as const) {
		if (query[field]) {
			add(`${COLUMNS[field]} = ?`, query[field]);
		}
	}
	if (query.dateRange?.start) {
		add("received_at >= ?", query.dateRange.start);
	}
	if (query.dateRange?.end) {
		add("received_at <= ?", query.dateRange.end);
	}
	return filter;
}

/** ` WHERE ...` of a filter, empty when it has no condition. */
export function whereOf({ conditions }: SqlFilter): string {
	return conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
}
