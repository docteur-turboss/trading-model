/**
 * Events the bus library and the audit-dlq CLI publish on the bus so the audit trail records what
 * happens to undelivered messages (audit-logger subscribes to these topics).
 */
export enum DlqEvent {
	EntryAdded = "dlq.entry.added",
	ReplayCompleted = "dlq.replay.completed",
	EntriesDeleted = "dlq.entries.deleted",
}

export interface DlqEntryAddedPayload {
	/** Id of the stored entry (dead stream). */
	entryId: string;
	/** Topic of the dead-lettered message, null when unknown. */
	topic: string | null;
	reason: string | null;
	/** Name of the API key that sent it through api-gateway (ADR-0059), null for internal callers. */
	actor: string | null;
}

export interface DlqReplayCompletedPayload {
	batchId: string;
	/** Topic the replay was restricted to, null for every topic. */
	topic: string | null;
	/** Ids of the replayed entries, absent from an N-1 publisher (ADR-0061). */
	ids?: string[];
	replayed: number;
	failed: number;
	/** API key name of a manual replay (ADR-0059), null for the auto-retry. */
	actor: string | null;
}

export interface DlqEntriesDeletedPayload {
	/** Topic of the dead stream; absent from events of releases before #3988. */
	topic?: string;
	/** Ids the operator asked to delete, published before the deletion. */
	ids: string[];
	deleted: number;
	/** API key name of the operator (ADR-0059), null when not called through api-gateway. */
	actor: string | null;
}

export interface DlqEventMap {
	[DlqEvent.EntryAdded]: DlqEntryAddedPayload;
	[DlqEvent.ReplayCompleted]: DlqReplayCompletedPayload;
	[DlqEvent.EntriesDeleted]: DlqEntriesDeletedPayload;
}

const DLQ_TOPICS = new Set<string>(Object.values(DlqEvent));

/**
 * A dead letter of a DLQ event must not publish another one: while
 * audit-logger is down each would dead-letter the next, without end.
 */
export function isDlqEventTopic(topic: string | null | undefined): boolean {
	return topic !== null && topic !== undefined && DLQ_TOPICS.has(topic);
}
