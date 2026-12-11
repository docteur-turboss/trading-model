import { DlqEvent } from "@trading-model/contracts/dlq-events";
import { z } from "zod";

const ACTOR = z.string().nullable();

export const DLQ_EVENT_VALIDATORS = {
	[DlqEvent.EntryAdded]: z.object({
		entryId: z.string(),
		topic: z.string().nullable(),
		reason: z.string().nullable(),
		actor: ACTOR,
	}),
	[DlqEvent.ReplayCompleted]: z.object({
		batchId: z.string(),
		topic: z.string().nullable(),
		ids: z.array(z.string()).optional(),
		replayed: z.number().int(),
		failed: z.number().int(),
		actor: ACTOR,
	}),
	[DlqEvent.EntriesDeleted]: z.object({
		topic: z.string().optional(),
		ids: z.array(z.string()),
		deleted: z.number().int(),
		actor: ACTOR,
	}),
};
