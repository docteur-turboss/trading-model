import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import { AdminEvent } from "./admin-events";
import { DecisionEvent } from "./decision-events";
import { DlqEvent } from "./dlq-events";
import type { EventEnumMap } from "./event-map";
import { RiskEvent } from "./risk-events";
import { TrainingEvent } from "./training-events";

const TRAINER = ServiceInstanceName.TraderTrainerService;
const AUDIT = ServiceInstanceName.AuditLoggerService;
const ADMIN = ServiceInstanceName.AdminInterfaceService;
const RISK = ServiceInstanceName.RiskExecutionService;

/** Services allowed to publish each topic (ADR-0073 §5). `dlq.entry.added` comes from any subscriber that dead-letters. */
export const EVENT_PUBLISHERS: Partial<
	Record<EventEnumMap, readonly ServiceInstanceName[]>
> = {
	[TrainingEvent.ModelPublished]: [TRAINER],
	[AdminEvent.ActionRecorded]: [ADMIN],
	[DlqEvent.EntryAdded]: [AUDIT, ServiceInstanceName.ModelEvaluatorService],
	[DlqEvent.ReplayCompleted]: [AUDIT],
	[DlqEvent.EntriesDeleted]: [AUDIT],
	[RiskEvent.OrderTransitioned]: [RISK],
	[RiskEvent.KillSwitchEngaged]: [RISK],
	[RiskEvent.KillSwitchRearmed]: [RISK],
	[RiskEvent.KillSwitchRearmRefused]: [RISK],
	[RiskEvent.LimitsLoaded]: [RISK],
	[DecisionEvent.PromotionLoaded]: [
		ServiceInstanceName.DecisionConsumerService,
	],
	[DecisionEvent.AllocationDecided]: [
		ServiceInstanceName.DecisionConsumerService,
	],
};

/** Bus services and the topics they subscribe to (Redis users of `redis.sh`). */
export const EVENT_SUBSCRIBERS: Partial<
	Record<ServiceInstanceName, readonly EventEnumMap[]>
> = {
	[AUDIT]: [
		...Object.values(TrainingEvent),
		...Object.values(DlqEvent),
		...Object.values(RiskEvent),
		...Object.values(DecisionEvent),
		...Object.values(AdminEvent),
	],
	[ServiceInstanceName.ModelEvaluatorService]: [TrainingEvent.ModelPublished],
};

/** False for a topic absent from `EVENT_PUBLISHERS` and for a publisher outside its list. */
export function isExpectedPublisher(topic: string, publisher: string): boolean {
	const allowed = EVENT_PUBLISHERS[topic as EventEnumMap] as
		| readonly string[]
		| undefined;
	return Boolean(allowed?.includes(publisher));
}
