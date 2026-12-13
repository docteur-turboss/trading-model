import { z } from "zod";

/**
 * Events the bus library and the audit-dlq CLI publish on the bus so the audit trail records what
 * happens to undelivered messages (audit-logger subscribes to these topics).
 */
export enum DlqEvent {
	EntryAdded = "dlq.entry.added",
	ReplayCompleted = "dlq.replay.completed",
	EntriesDeleted = "dlq.entries.deleted",
}

const ACTOR = z.string().nullable();

export const DLQ_EVENT_VALIDATORS = {
	[DlqEvent.EntryAdded]: z.object({
		/** Id of the stored entry (dead stream). */
		entryId: z.string(),
		/** Topic of the dead-lettered message, null when unknown. */
		topic: z.string().nullable(),
		reason: z.string().nullable(),
		/** Name of the API key that sent it through api-gateway (ADR-0059), null for internal callers. */
		actor: ACTOR,
	}),
	[DlqEvent.ReplayCompleted]: z.object({
		batchId: z.string(),
		/** Topic the replay was restricted to, null for every topic. */
		topic: z.string().nullable(),
		/**
		 * Ids of the replayed entries, absent from an N-1 publisher (ADR-0061). The event dlq-cli
		 * publishes before a replay lists the ids asked for, with `replayed` and `failed` at 0.
		 */
		ids: z.array(z.string()).optional(),
		replayed: z.number().int(),
		failed: z.number().int(),
		actor: ACTOR,
	}),
	[DlqEvent.EntriesDeleted]: z.object({
		/** Topic of the dead stream; absent from events of releases before #3988. */
		topic: z.string().optional(),
		/** Ids the operator asked to delete, published before the deletion. */
		ids: z.array(z.string()),
		deleted: z.number().int(),
		actor: ACTOR,
	}),
};

export type DlqEventMap = {
	[TEvent in DlqEvent]: z.infer<(typeof DLQ_EVENT_VALIDATORS)[TEvent]>;
};

const DLQ_TOPICS = new Set<string>(Object.values(DlqEvent));

/**
 * A dead letter of a DLQ event must not publish another one: while
 * audit-logger is down each would dead-letter the next, without end.
 */
export function isDlqEventTopic(topic: string | null | undefined): boolean {
	return topic !== null && topic !== undefined && DLQ_TOPICS.has(topic);
}
