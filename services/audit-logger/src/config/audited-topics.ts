import type { EventEnumMap } from "@trading-model/contracts/event-map";
import { EVENT_SUBSCRIBERS } from "@trading-model/contracts/event-routes";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";

/** Training, DLQ and risk topics. Market data stays in MySQL (ADR-0027, ADR-0051), not chained. */
export function auditedTopics(): EventEnumMap[] {
	return [...(EVENT_SUBSCRIBERS[ServiceInstanceName.AuditLoggerService] ?? [])];
}
