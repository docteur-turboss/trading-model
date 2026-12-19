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
	pending: number;
	/** Age of the oldest of them, 0 when there is none. */
	oldestPendingAgeMs: number;
}

/** Entries older than this are trimmed, delivered or not: a subscriber gone longer misses them. */
export const JOURNAL_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Guard length of a stream (`XTRIM MAXLEN ~`): far above a normal backlog, it only bounds a burst that would fill Redis (`noeviction`). Entries beyond it are trimmed, delivered or not. */
export const JOURNAL_MAX_LEN = 500_000;
