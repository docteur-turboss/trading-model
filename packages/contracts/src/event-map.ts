import type { DlqEvent, DlqEventMap } from "./dlq-events";
import type { RiskEvent, RiskEventMap } from "./risk-events";
import type { TrainingEvent, TrainingEventMap } from "./training-events";

export interface EventMap extends TrainingEventMap, DlqEventMap, RiskEventMap {}

export type EventEnumMap = `${TrainingEvent}` | `${DlqEvent}` | `${RiskEvent}`;
