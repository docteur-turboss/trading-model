import type { AdminEvent } from "./admin-events";
import type { DecisionEvent } from "./decision-events";
import type { DlqEvent } from "./dlq-events";
import type { RiskEvent } from "./risk-events";
import type { TrainingEvent } from "./training-events";

export type EventEnumMap =
	| `${TrainingEvent}`
	| `${DlqEvent}`
	| `${RiskEvent}`
	| `${DecisionEvent}`
	| `${AdminEvent}`;
