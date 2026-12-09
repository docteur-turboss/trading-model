import type { Message } from "@trading-model/contracts/message-types";
import type { Topic } from "@trading-model/primitives/primitives";

/** One consumer group of the journal: the subscriber service of a topic. */
export interface JournalGroup {
	topic: Topic;
	service: string;
}

export interface JournalEntry {
	/** Position in the topic's log, opaque to callers. */
	id: string;
	message: Message;
	/** Delivery attempts including the one this read starts (shared by the replicas). */
	deliveries: number;
}

/** Backlog of one group: entries not yet acknowledged, read or not. */
export interface JournalGroupLag extends JournalGroup {
	/** Entries delivered and not acknowledged, plus entries never read. */
	pending: number;
	/** Age of the oldest of them, 0 when there is none. */
	oldestPendingAgeMs: number;
}

/** Entries older than this are trimmed, delivered or not: a subscriber gone longer misses them. */
export const JOURNAL_RETENTION_MS = 24 * 60 * 60 * 1000;
