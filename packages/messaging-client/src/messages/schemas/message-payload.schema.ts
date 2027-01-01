import { ADMIN_EVENT_VALIDATORS } from "@trading-model/contracts/admin-events";
import { DECISION_EVENT_VALIDATORS } from "@trading-model/contracts/decision-events";
import { DLQ_EVENT_VALIDATORS } from "@trading-model/contracts/dlq-events";
import type { EventEnumMap } from "@trading-model/contracts/event-map";
import { RISK_EVENT_VALIDATORS } from "@trading-model/contracts/risk-events";
import { TRAINING_EVENT_VALIDATORS } from "@trading-model/contracts/training-events";
import { z } from "zod";

export const EVENT_VALIDATORS = {
	...TRAINING_EVENT_VALIDATORS,
	...DLQ_EVENT_VALIDATORS,
	...RISK_EVENT_VALIDATORS,
	...DECISION_EVENT_VALIDATORS,
	...ADMIN_EVENT_VALIDATORS,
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
