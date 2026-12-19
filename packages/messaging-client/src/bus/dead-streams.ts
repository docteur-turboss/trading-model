import type { Message } from "@trading-model/contracts/message-types";
import { logger } from "@trading-model/runtime-http/logger";
import { messageManagerError } from "../shared/errors";
import type { JournalGroup } from "./journal.port";
import type { RedisMessageJournal } from "./redis-journal";

/** One dead letter: what a group could not process, kept until an operator replays or deletes it. */
export interface DeadLetter {
	/** Entry id in the dead stream. */
	id: string;
	topic: string;
	group: string;
	attempts: number;
	reason: string;
	message: Message;
	deadAt: number;
}

/** Guard length of a dead stream (`XTRIM MAXLEN ~`), beside the age cap. */
const DEAD_LETTER_MAX_LEN = 50_000;

/**
 * Age kept in a dead stream (ADR-0073 §4, issue #2195): each new dead letter trims the
 * entries older than this with `MINID ~`, so a full Redis cannot stop the bus. Seven days
 * let an operator replay or delete after `BusDeadLetters`; the `dlq.entry.added` audit
 * event outlives the purge.
 */
const DEAD_LETTER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Dead streams (ADR-0073): `<prefix>:dead:<topic>`, trimmed by age
 * ({@link DEAD_LETTER_RETENTION_MS}) on write. A message is copied there and
 * acknowledged in the journal in one `MULTI`/`EXEC`.
 */
export class DeadStreams {
	constructor(private readonly _journal: RedisMessageJournal) {}

	/**
	 * @returns the id of the entry in the dead stream.
	 * @throws when the transaction fails: the entry then stays pending and is retried.
	 */
	async deadLetter(
		group: JournalGroup,
		entryId: string,
		message: Message,
		reason: string,
		attempts: number
	): Promise<string> {
		const now = Date.now();
		const tx = this._journal.redis.multi();
		tx.call(
			"XADD",
			this._dead(group.topic),
			"MINID",
			"~",
			String(now - DEAD_LETTER_RETENTION_MS),
			"*",
			"group",
			group.service,
			"attempts",
			String(attempts),
			"reason",
			reason,
			"deadAt",
			String(now),
			"message",
			JSON.stringify(message)
		);
		tx.call(
			"XTRIM",
			this._dead(group.topic),
			"MAXLEN",
			"~",
			String(DEAD_LETTER_MAX_LEN)
		);
		tx.call("XACK", this._journal.stream(group.topic), group.service, entryId);
		const results = await tx.exec();
		const failed = results?.find(([err]) => err)?.[0];
		if (!results || failed) {
			throw messageManagerError("Dead letter not stored", {
				cause: failed ?? undefined,
			});
		}
		const cut = Number(results[1]?.[1]);
		if (cut > 0) {
			logger.warn("Dead stream length guard trimmed entries", {
				context: { topic: group.topic, trimmed: cut },
			});
		}
		return results[0]?.[1] as string;
	}

	/**
	 * Up to 100 dead letters of a topic, oldest first. Pass the id of the last letter
	 * received as `after` (exclusive) to read the next page.
	 */
	list(topic: string, after?: string): Promise<DeadLetter[]> {
		return this._range(topic, after ? `(${after}` : "-", "+", 100);
	}

	/**
	 * Gives the entry back to its group only, under its own `messageId`, then
	 * removes it. A crash between the two replays it twice: subscribers
	 * deduplicate on `messageId`.
	 *
	 * @returns false when the entry does not exist.
	 * @throws when `metadata.topic` is not `topic`: the replay would write into another stream.
	 */
	async replay(topic: string, id: string): Promise<boolean> {
		const [found] = await this._range(topic, id, id, 1);
		if (!found) {
			return false;
		}
		if (found.message.metadata?.topic !== topic) {
			throw messageManagerError(
				`Dead letter ${id} not replayed: metadata.topic differs from ${topic}`
			);
		}
		await this._journal.append(found.message, [found.group], found.group);
		await this._journal.redis.call("XDEL", this._dead(topic), id);
		return true;
	}

	async delete(topic: string, id: string): Promise<boolean> {
		return (
			Number(await this._journal.redis.call("XDEL", this._dead(topic), id)) > 0
		);
	}

	async length(topic: string): Promise<number> {
		return Number(await this._journal.redis.call("XLEN", this._dead(topic)));
	}

	private async _range(
		topic: string,
		from: string,
		to: string,
		count: number
	): Promise<DeadLetter[]> {
		const reply = (await this._journal.redis.call(
			"XRANGE",
			this._dead(topic),
			from,
			to,
			"COUNT",
			String(count)
		)) as [string, string[]][];
		return reply.map(([id, flat]) => this._parse(topic, id, flat));
	}

	private _parse(topic: string, id: string, flat: string[]): DeadLetter {
		const field = (name: string) => flat[flat.indexOf(name) + 1] as string;
		return {
			id,
			topic,
			group: field("group"),
			attempts: Number(field("attempts")),
			reason: field("reason"),
			deadAt: Number(field("deadAt")),
			message: JSON.parse(field("message")) as Message,
		};
	}

	private _dead(topic: string): string {
		return `${this._journal.keyPrefix}:dead:${topic}`;
	}
}
