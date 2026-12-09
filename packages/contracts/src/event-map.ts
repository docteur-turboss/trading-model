import type { DlqEvent } from "./dlq-events";
import type { RiskEvent } from "./risk-events";
import type { TrainingEvent } from "./training-events";

/** Union of all valid event message string values. */
export type EventEnumMap = `${TrainingEvent}` | `${DlqEvent}` | `${RiskEvent}`;
