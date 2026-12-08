import type { DlqEvent, DlqEventMap } from "./dlq-events";
import type { RiskEvent, RiskEventMap } from "./risk-events";
import type { TrainingEvent, TrainingEventMap } from "./training-events";

/** Union interface combining all per-context event maps. */
export interface EventMap extends TrainingEventMap, DlqEventMap, RiskEventMap {}

/** Union of all valid event message string values. */
export type EventEnumMap = `${TrainingEvent}` | `${DlqEvent}` | `${RiskEvent}`;
