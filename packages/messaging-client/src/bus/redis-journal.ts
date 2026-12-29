import { normalizeError } from "@trading-model/contracts/errors";
import type { Message } from "@trading-model/contracts/message-types";
import { logger } from "@trading-model/runtime-http/logger";
import { messageManagerError } from "../shared/errors";
import {
	JOURNAL_MAX_LEN,
	JOURNAL_RETENTION_MS,
	type JournalEntry,
	type JournalGroup,
	type JournalGroupLag,
} from "./journal.port";
import {
	JOURNAL_TRIMMED_PENDING_TOTAL,
	JOURNAL_UNREADABLE_TOTAL,
} from "./metrics";

/** The ioredis commands the bus uses (a client of `@trading-model/persistence` fits). */
export interface BusRedis {
	call(command: string, ...args: string[]): Promise<unknown>;
	sadd(key: string, ...members: string[]): Promise<unknown>;
	smembers(key: string): Promise<string[]>;
	/** `MULTI`/`EXEC`: each result is `[error, reply]`, `null` when the transaction was discarded. */
	multi(): {
		call(command: string, ...args: string[]): unknown;
		exec(): Promise<[Error | null, unknown][] | null>;
	};
}

export interface BlockingBusRedis {
	call(command: string, ...args: string[]): Promise<unknown>;
	sadd(key: string, ...members: string[]): Promise<unknown>;
	disconnect(): void;
}

export interface RedisMessageJournalDeps {
	redis: BusRedis;
	/**
	 * Opens a connection of its own for a blocking read (`XREADGROUP BLOCK`
	 * holds its connection, so one per group); absent: reads never block.
	 */
	openBlockingRedis?: () => BlockingBusRedis;
	/** Opens the connection of `XADD` (opened once); absent: writes share `redis`. */
	openWriteRedis?: () => BlockingBusRedis | Promise<BlockingBusRedis>;
	keyPrefix: string;
	now?: () => number;
}

/**
 * Options of the `XADD` connection.
 * No offline queue: an `XADD` queued offline could land after the 503 and the publisher's retry would duplicate it.
 * Offline, a write fails at once. `lazyConnect` off: a lazy client has no stream yet and would reject the first write.
 */
export const JOURNAL_WRITE_OPTIONS = {
	commandTimeout: 2000,
	enableOfflineQueue: false,
	lazyConnect: false,
};
/** The ioredis client `openJournalWriter` duplicates, reduced to what it uses. */
interface DuplicableRedis {
	duplicate(options: typeof JOURNAL_WRITE_OPTIONS): BlockingBusRedis & {
		once(event: "ready", listener: () => void): unknown;
	};
}

/**
 * Opens the `XADD` connection and waits for `ready`: with no offline queue, a write sent
 * while the client is still `connecting` would be rejected. Rejects after `commandTimeout`.
 */
export function openJournalWriter(
	redis: DuplicableRedis
): Promise<BlockingBusRedis> {
	const writer = redis.duplicate(JOURNAL_WRITE_OPTIONS);
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			writer.disconnect();
			reject(messageManagerError("Journal write connection not ready"));
		}, JOURNAL_WRITE_OPTIONS.commandTimeout);
		writer.once("ready", () => {
			clearTimeout(timer);
			resolve(writer);
		});
	});
}
const FIELD = "message";
const ONLY_FIELD = "only";

/** `[k1, v1, k2, v2, ...]` of an XINFO reply as an object. */
function toRecord(flat: unknown[]): Record<string, unknown> {
	const record: Record<string, unknown> = {};
	for (let i = 0; i < flat.length; i += 2) {
		record[String(flat[i])] = flat[i + 1];
	}
	return record;
}

/** Sign of `left - right` for stream ids `<ms>-<seq>`. */
function compareStreamIds(left: string, right: string): number {
	const [aMs = 0, aSeq = 0] = left.split("-").map(Number);
	const [bMs = 0, bSeq = 0] = right.split("-").map(Number);
	return aMs - bMs || aSeq - bSeq;
}

type StreamReply = [id: string, fields: string[] | null][] | null;

export function isRedisError(err: unknown, code: string): boolean {
	return err instanceof Error && err.message.includes(code);
}

/**
 * Journal in Redis Streams (ADR-0073): one stream per topic, one consumer
 * group per subscriber service. The pending list of each group carries the
 * retry state (last attempt, number of deliveries) shared by all replicas.
 * Never `KEYS` (not granted by ACL, ADR-0047): the groups are listed from a set.
 */
export class RedisMessageJournal {
	private readonly _now: () => number;
	private readonly _subscribed = new Map<
		string,
		{ value: boolean; until: number }
	>();
	private readonly _gapChecked = new Set<string>();
	private readonly _readers = new Map<string, BlockingBusRedis>();
	private _writer: Promise<BlockingBusRedis> | undefined;

	constructor(private readonly _deps: RedisMessageJournalDeps) {
		this._now = _deps.now ?? Date.now;
	}

	/** Makes the group exist and known to every replica. Idempotent, never cached: a stream Redis lost loses its groups too. */
	async register(
		group: JournalGroup,
		redis: Pick<BusRedis, "call" | "sadd"> = this._deps.redis
	): Promise<void> {
		await Promise.all([
			// "$": a group sees what is written after it exists, so it must exist before the XADD.
			redis
				.call(
					"XGROUP",
					"CREATE",
					this.stream(group.topic),
					group.service,
					"$",
					"MKSTREAM"
				)
				.catch((err: unknown) => {
					if (!isRedisError(err, "BUSYGROUP")) {
						throw err;
					}
				}),
			redis.sadd(this._groupsKey(), `${group.topic}|${group.service}`),
		]);
	}

	/** Closes the blocking connections, which ends the reads waiting on them. */
	close(): void {
		for (const reader of this._readers.values()) {
			reader.disconnect();
		}
		this._readers.clear();
		// biome-ignore lint/plugin: a writer that failed to open has nothing to disconnect; append() already got the rejection
		void this._writer?.then(
			(writer) => writer.disconnect(),
			() => undefined
		);
		this._writer = undefined;
	}

	/**
	 * Writes the message; resolves once it is durable. Creates the groups of `services` first so
	 * that none of them can miss it. `onlyFor`: replay of a dead letter, only this service's group
	 * delivers the entry.
	 */
	async append(
		message: Message,
		services: readonly string[],
		onlyFor?: string
	): Promise<void> {
		const { topic } = message.metadata;
		// Re-register on every append: a replica may have retired a group since, and a stream Redis lost
		// (restart without AOF) has no groups left; a group created after XADD would miss this message.
		const now = this._now();
		const writer = await this._writeRedis();
		await Promise.all(
			services.map((service) => this.register({ topic, service }, writer))
		);
		await writer.call(
			"XADD",
			this.stream(topic),
			"MINID",
			"~",
			String(now - JOURNAL_RETENTION_MS),
			"*",
			FIELD,
			JSON.stringify(message),
			...(onlyFor ? [ONLY_FIELD, onlyFor] : [])
		);
		// XADD takes one trim strategy: the age above, the length guard here.
		// The entry is written: a guard failure must not reject the publish (a retry would duplicate it).
		try {
			const cut = await writer.call(
				"XTRIM",
				this.stream(topic),
				"MAXLEN",
				"~",
				String(JOURNAL_MAX_LEN)
			);
			if (Number(cut) > 0) {
				logger.warn("Journal length guard trimmed entries", {
					context: { topic, trimmed: Number(cut) },
				});
			}
		} catch (error) {
			logger.warn("Journal length guard failed, trimmed at the next publish", {
				context: { topic },
				error,
			});
		}
	}

	/** True when a consumer group reads the topic (cached 1 s): without one a message would reach nobody. */
	async hasSubscribers(topic: string): Promise<boolean> {
		const cached = this._subscribed.get(topic);
		if (cached && cached.until > this._now()) {
			return cached.value;
		}
		let value: boolean;
		try {
			value =
				(
					(await this._deps.redis.call(
						"XINFO",
						"GROUPS",
						this.stream(topic)
					)) as unknown[]
				).length > 0;
		} catch (err) {
			if (!isRedisError(err, "no such key")) {
				throw err;
			}
			value = false;
		}
		this._subscribed.set(topic, { value, until: this._now() + 1000 });
		return value;
	}

	/** Gives back the delivery attempt just taken (a retry owed to an outage, not to the message); the retry delay restarts now. */
	async refundDelivery(
		group: JournalGroup,
		consumer: string,
		id: string,
		deliveries: number
	): Promise<void> {
		await this._deps.redis.call(
			"XCLAIM",
			this.stream(group.topic),
			group.service,
			consumer,
			"0",
			id,
			"RETRYCOUNT",
			String(Math.max(0, deliveries - 1)),
			"JUSTID"
		);
	}

	async groups(): Promise<JournalGroup[]> {
		const members = await this._deps.redis.smembers(this._groupsKey());
		return members.map((member) => {
			const cut = member.lastIndexOf("|");
			return {
				topic: member.slice(0, cut) as JournalGroup["topic"],
				service: member.slice(cut + 1),
			};
		});
	}

	async readNew(
		group: JournalGroup,
		consumer: string,
		count: number,
		blockMs?: number
	): Promise<JournalEntry[]> {
		let reply: [stream: string, entries: StreamReply][] | null;
		try {
			await this._countTrimmedUnread(group);
			reply = (await this._reader(group, blockMs).call(
				"XREADGROUP",
				"GROUP",
				group.service,
				consumer,
				"COUNT",
				String(count),
				...(blockMs ? ["BLOCK", String(blockMs)] : []),
				"STREAMS",
				this.stream(group.topic),
				">"
			)) as typeof reply;
		} catch (err) {
			await this._recoverNoGroup(err, group);
			return [];
		}
		return this._parse(group, reply?.[0]?.[1] ?? null);
	}

	/**
	 * Pending entries whose last attempt is older than `dueAfterMs(deliveries)` (never below
	 * `floorMs`), taken over by `consumer` from whichever replica owned them, even a dead one.
	 * Ids in `skip` (still handled by the caller) are not claimed, so their delivery count stays right.
	 */
	async claimDue(
		group: JournalGroup,
		consumer: string,
		retry: { floorMs: number; dueAfterMs: (deliveries: number) => number },
		count: number,
		skip: ReadonlySet<string> = new Set()
	): Promise<JournalEntry[]> {
		const stream = this.stream(group.topic);
		let pending: [
			id: string,
			consumer: string,
			idleMs: number,
			deliveries: number,
		][];
		try {
			pending = (await this._deps.redis.call(
				"XPENDING",
				stream,
				group.service,
				"IDLE",
				String(retry.floorMs),
				"-",
				"+",
				String(count + skip.size)
			)) as typeof pending;
		} catch (err) {
			await this._recoverNoGroup(err, group);
			return [];
		}
		// Drawn once per delivery count: a second jitter draw above the idle time would refuse the XCLAIM.
		const drawn = new Map<number, number>();
		const dueAfterMs = (deliveries: number): number => {
			const ms = drawn.get(deliveries) ?? retry.dueAfterMs(deliveries);
			drawn.set(deliveries, ms);
			return ms;
		};
		const due = pending
			.filter(
				([id, , idleMs, deliveries]) =>
					!skip.has(id) && idleMs >= dueAfterMs(deliveries)
			)
			.slice(0, count);
		// One XCLAIM per min-idle value. MIN-IDLE makes each claim atomic: of two replicas, one wins.
		const idsByMinIdle = new Map<number, string[]>();
		for (const [id, , , deliveries] of due) {
			const minIdle = dueAfterMs(deliveries);
			const ids = idsByMinIdle.get(minIdle) ?? [];
			ids.push(id);
			idsByMinIdle.set(minIdle, ids);
		}
		const batches = await Promise.all(
			[...idsByMinIdle].map(async ([minIdle, ids]) => {
				const claimed = (await this._deps.redis.call(
					"XCLAIM",
					stream,
					group.service,
					consumer,
					String(minIdle),
					...ids
				)) as StreamReply;
				return this._parse(group, claimed);
			})
		);
		// Back to the XPENDING order, each entry with its own delivery count.
		const byId = new Map(batches.flat().map((entry) => [entry.id, entry]));
		return due.flatMap(([id, , , deliveries]) => {
			const entry = byId.get(id);
			return entry ? [{ ...entry, deliveries: deliveries + 1 }] : [];
		});
	}

	/** Removes the group's consumers (dead replicas) with nothing pending and idle for `idleMs`, except `keep`. */
	async pruneConsumers(
		group: JournalGroup,
		keep: string,
		idleMs: number
	): Promise<void> {
		const stream = this.stream(group.topic);
		let rows: unknown[][];
		try {
			rows = (await this._deps.redis.call(
				"XINFO",
				"CONSUMERS",
				stream,
				group.service
			)) as unknown[][];
		} catch (err) {
			await this._recoverNoGroup(err, group);
			return;
		}
		for (const row of rows) {
			const info = toRecord(row);
			const name = String(info.name);
			if (
				name !== keep &&
				Number(info.pending) === 0 &&
				Number(info.idle) >= idleMs
			) {
				await this._deps.redis.call(
					"XGROUP",
					"DELCONSUMER",
					stream,
					group.service,
					name
				);
			}
		}
	}

	/** Lag of the groups of `service` and `topics` only when given: a bus user has no right on any other stream. */
	async lag(
		service?: string,
		topics?: readonly string[]
	): Promise<JournalGroupLag[]> {
		const groups = (await this.groups()).filter(
			(group) =>
				(!service || group.service === service) &&
				(!topics || topics.includes(group.topic))
		);
		const infos = new Map<string, Record<string, unknown>>();
		for (const topic of new Set(groups.map((group) => group.topic))) {
			try {
				// One call per topic lists all its groups (Redis >= 7 for `lag`).
				const reply = (await this._deps.redis.call(
					"XINFO",
					"GROUPS",
					this.stream(topic)
				)) as unknown[][];
				for (const flat of reply) {
					const info = toRecord(flat);
					infos.set(`${topic}|${info.name}`, info);
				}
			} catch (err) {
				// The stream is gone (Redis restart without AOF): nothing is pending on it.
				if (!isRedisError(err, "no such key")) {
					throw err;
				}
			}
		}
		const now = this._now();
		// One group per task: its two reads stay ordered, groups overlap.
		const results = await Promise.all(
			groups.map(async (group): Promise<JournalGroupLag | undefined> => {
				const info = infos.get(`${group.topic}|${group.service}`);
				if (!info) {
					return undefined;
				}
				const stream = this.stream(group.topic);
				let count: number;
				let oldestPending: string | null;
				let unread: [string, unknown][];
				try {
					[count, oldestPending] = (await this._deps.redis.call(
						"XPENDING",
						stream,
						group.service
					)) as [number, string | null];
					unread = (await this._deps.redis.call(
						"XRANGE",
						stream,
						`(${info["last-delivered-id"]}`,
						"+",
						"COUNT",
						"1"
					)) as [string, unknown][];
				} catch (err) {
					// The group vanished since XINFO: skip it, keep the others.
					if (isRedisError(err, "NOGROUP")) {
						return undefined;
					}
					throw err;
				}
				// shortcut: a nil `lag` (Redis cannot tell after an XDEL) counts the one unread entry seen, upgrade with a XLEN walk if it ever matters.
				const unreadCount = Number(info.lag ?? unread.length);
				const oldest = [oldestPending, unread[0]?.[0]]
					.filter((id): id is string => Boolean(id))
					.map((id) => Number(id.split("-")[0]))
					.sort((first, second) => first - second)[0];
				return {
					...group,
					pending: count + unreadCount,
					oldestPendingAgeMs:
						oldest === undefined ? 0 : Math.max(0, now - oldest),
				};
			})
		);
		return results.filter(
			(entry): entry is JournalGroupLag => entry !== undefined
		);
	}

	async ack(group: JournalGroup, ...ids: string[]): Promise<void> {
		await this._deps.redis.call(
			"XACK",
			this.stream(group.topic),
			group.service,
			...ids
		);
	}

	/**
	 * Once per group and process, before its first read: entries the 24 h trim removed while the group
	 * was stopped are never delivered, so `_parse` cannot see them. The gap is the entries trimmed
	 * (`entries-added - length`) minus those the group read; none when its cursor reached the first entry.
	 * shortcut: a gap already crossed leaves `entries-read` short by its size, so a second gap overcounts by that much; replicas restarting together each count the same gap (per-process counter).
	 */
	private async _countTrimmedUnread(group: JournalGroup): Promise<void> {
		const key = `${group.topic}|${group.service}`;
		if (this._gapChecked.has(key)) {
			return;
		}
		const stream = this.stream(group.topic);
		const call = this._deps.redis.call.bind(this._deps.redis);
		let info: Record<string, unknown>;
		let groupInfo: Record<string, unknown> | undefined;
		try {
			info = toRecord((await call("XINFO", "STREAM", stream)) as unknown[]);
			groupInfo = ((await call("XINFO", "GROUPS", stream)) as unknown[][])
				.map(toRecord)
				.find((row) => row.name === group.service);
		} catch (err) {
			// No stream or group yet: nothing to lose, checked on the next read.
			if (isRedisError(err, "no such key") || isRedisError(err, "NOGROUP")) {
				return;
			}
			throw err;
		}
		this._gapChecked.add(key);
		const first = (info["first-entry"] as [string] | null)?.[0];
		const read = groupInfo?.["entries-read"];
		if (!first || typeof read !== "number" || !groupInfo) {
			return;
		}
		const afterCursor =
			compareStreamIds(first, String(groupInfo["last-delivered-id"])) > 0;
		const lost = Number(info["entries-added"]) - Number(info.length) - read;
		if (afterCursor && lost > 0) {
			JOURNAL_TRIMMED_PENDING_TOTAL.inc(
				{ topic: group.topic, service: group.service },
				lost
			);
			logger.error(
				"Journal entries trimmed before the group read them: messages lost",
				{
					topic: group.topic,
					service: group.service,
					lost,
				}
			);
		}
	}

	/** Parses entries; acks trimmed ones (no body) so they leave the pending list on any Redis version. */
	private async _parse(
		group: JournalGroup,
		reply: StreamReply
	): Promise<JournalEntry[]> {
		const entries: JournalEntry[] = [];
		// Entries never handed to the caller: acked together.
		const settled: string[] = [];
		const labels = { topic: group.topic, service: group.service };
		for (const [id, fields] of reply ?? []) {
			const at = fields?.indexOf(FIELD) ?? -1;
			const only = fields?.indexOf(ONLY_FIELD) ?? -1;
			// Targeted replay: the other groups see the entry too and settle it unread (not a loss).
			const forOthers =
				fields && only >= 0 && fields[only + 1] !== group.service;
			if (fields && at >= 0 && forOthers) {
				settled.push(id);
			} else if (fields && at >= 0) {
				let message: Message;
				try {
					message = JSON.parse(fields[at + 1] as string) as Message;
				} catch (err) {
					// Not JSON: no `Message` to dead-letter, so it is counted, logged and acked; the others go on.
					JOURNAL_UNREADABLE_TOTAL.inc(labels);
					logger.error("Journal entry unreadable: dropped", {
						...labels,
						entryId: id,
						error: normalizeError(err),
					});
					settled.push(id);
					continue;
				}
				entries.push({ id, message, deliveries: 1 });
			} else {
				// Trimmed (24 h) before delivery: the message is gone for good, so it is counted, logged and alerted.
				JOURNAL_TRIMMED_PENDING_TOTAL.inc(labels);
				logger.error("Journal entry trimmed before delivery: message lost", {
					...labels,
					entryId: id,
				});
				settled.push(id);
			}
		}
		if (settled.length > 0) {
			await this.ack(group, ...settled);
		}
		return entries;
	}

	/** NOGROUP: Redis lost the stream (restart without AOF), create the group again; any other error is rethrown. */
	private async _recoverNoGroup(
		err: unknown,
		group: JournalGroup
	): Promise<void> {
		if (!isRedisError(err, "NOGROUP")) {
			throw err;
		}
		await this.register(group);
	}

	private _writeRedis(): Promise<Pick<BlockingBusRedis, "call" | "sadd">> {
		if (!this._deps.openWriteRedis) {
			return Promise.resolve(this._deps.redis);
		}
		if (!this._writer) {
			const opening = Promise.resolve(this._deps.openWriteRedis());
			// A writer that never became ready is not kept: the next append opens another.
			// biome-ignore lint/plugin: the rejection still reaches the caller through `this._writer`; this only drops the cache
			opening.catch(() => {
				if (this._writer === opening) {
					this._writer = undefined;
				}
			});
			this._writer = opening;
		}
		return this._writer;
	}

	private _reader(group: JournalGroup, blockMs?: number) {
		if (!(blockMs && this._deps.openBlockingRedis)) {
			return this._deps.redis;
		}
		const key = `${group.topic}|${group.service}`;
		let reader = this._readers.get(key);
		if (!reader) {
			reader = this._deps.openBlockingRedis();
			this._readers.set(key, reader);
		}
		return reader;
	}

	/** Key prefix of the bus streams (`<prefix>:journal:<topic>`, `<prefix>:dead:<topic>`). */
	get keyPrefix(): string {
		return this._deps.keyPrefix;
	}

	get redis(): BusRedis {
		return this._deps.redis;
	}

	stream(topic: string): string {
		return `${this._deps.keyPrefix}:journal:${topic}`;
	}

	private _groupsKey(): string {
		return `${this._deps.keyPrefix}:journal-groups`;
	}
}
