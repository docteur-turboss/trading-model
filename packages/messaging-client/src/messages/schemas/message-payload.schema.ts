import type { EventEnumMap } from "@trading-model/contracts/event-map";
import { z } from "zod";

import { DLQ_EVENT_VALIDATORS } from "./dlq-event.schema";
import {
	DECISION_EVENT_VALIDATORS,
	RISK_EVENT_VALIDATORS,
} from "./risk-event.schema";
import { TRAINING_EVENT_VALIDATORS } from "./training-event.schema";

export const EVENT_VALIDATORS = {
	...TRAINING_EVENT_VALIDATORS,
	...DLQ_EVENT_VALIDATORS,
	...RISK_EVENT_VALIDATORS,
	...DECISION_EVENT_VALIDATORS,
	// satisfies: tsc fails when a topic of EventEnumMap has no validator.
} satisfies Record<EventEnumMap, z.ZodType>;

export const MESSAGE_PAYLOAD_SCHEMA = z.discriminatedUnion(
	"type",
	Object.entries(EVENT_VALIDATORS).map(
		([type, schema]) =>
			z.object({
				type: z.literal(type),
				data: schema,
			})
		// as unknown as: Zod union needs a non-empty tuple type, built from a runtime list
	) as unknown as [z.ZodObject<z.ZodRawShape>, ...z.ZodObject<z.ZodRawShape>[]]
);
