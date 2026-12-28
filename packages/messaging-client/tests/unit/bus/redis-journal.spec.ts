import { describe, expect, it, jest } from "@jest/globals";
import type { Message } from "@trading-model/contracts/message-types";
import { logger } from "@trading-model/runtime-http/logger";
import {
	JOURNAL_MAX_LEN,
	JOURNAL_RETENTION_MS,
} from "../../../src/bus/journal.port";
import { JOURNAL_TRIMMED_PENDING_TOTAL } from "../../../src/bus/metrics";
import {
	JOURNAL_WRITE_OPTIONS,
	openJournalWriter,
	RedisMessageJournal,
	type RedisMessageJournalDeps,
} from "../../../src/bus/redis-journal";
import { createMockMessage } from "../../fixtures/broker.fixture";

const GROUP = { topic: "test.topic", service: "trader-trainer" } as never;
const NOW = 1_700_000_000_000;

function setup(
	call: (...args: string[]) => Promise<unknown> = async (name) =>
		name === "EXISTS" ? 1 : "OK",
	deps: Partial<RedisMessageJournalDeps> = {}
) {
	const redis = {
		call: jest.fn(call),
		sadd: jest.fn(async (..._args: any[]) => 1),
		smembers: jest.fn(async (..._args: any[]) => ["test.topic|trader-trainer"]),
	};
	return {
		redis,
		journal: new RedisMessageJournal({
			redis: redis as never,
			keyPrefix: "p",
			now: () => NOW,
			...deps,
		}),
	};
}

const stored = (message: Message) => ["message", JSON.stringify(message)];

describe("RedisMessageJournal", () => {
	it("should remove only idle consumers with nothing pending", async () => {
		const row = (name: string, pending: number, idle: number) => [
			"name",
			name,
			"pending",
			pending,
			"idle",
			idle,
		];
		const { redis, journal } = setup(async (name) =>
			name === "XINFO"
				? [
						row("dead", 0, 9e6),
						row("busy", 2, 9e6),
						row("me", 0, 9e6),
						row("new", 0, 1),
					]
				: "OK"
		);

		await journal.pruneConsumers(GROUP, "me", 600_000);

		const deletes = redis.call.mock.calls.filter(([name]) => name === "XGROUP");
		expect(deletes).toEqual([
			[
				"XGROUP",
				"DELCONSUMER",
				"p:journal:test.topic",
				"trader-trainer",
				"dead",
			],
		]);
	});

	it("should create the group of each service before writing the message, trimming old entries", async () => {
		const { redis, journal } = setup();
		const message = createMockMessage("payload");

		await journal.append(message, ["trader-trainer", "audit-logger"]);

		const commands = redis.call.mock.calls.map((args) => args.slice(0, 3));
		expect(commands.map(([name]) => name)).toEqual([
			"XGROUP",
			"XGROUP",
			"XADD",
			"XTRIM",
		]);
		expect(redis.call).toHaveBeenCalledWith(
			"XADD",
			"p:journal:test.topic",
			"MINID",
			"~",
			String(NOW - JOURNAL_RETENTION_MS),
			"*",
			"message",
			JSON.stringify(message)
		);
		expect(redis.call).toHaveBeenLastCalledWith(
			"XTRIM",
			"p:journal:test.topic",
			"MAXLEN",
			"~",
			String(JOURNAL_MAX_LEN)
		);
		expect(redis.sadd).toHaveBeenCalledWith(
			"p:journal-groups",
			"test.topic|trader-trainer"
		);
		// Registered again each time: a retire elsewhere may have removed a group.
		await journal.append(message, ["trader-trainer"]);
		expect(redis.sadd).toHaveBeenCalledTimes(3);

		// A targeted replay creates its own group only and marks the entry for it.
		await journal.append(message, ["audit-logger"], "audit-logger");
		expect(
			redis.call.mock.calls.filter(([name]) => name === "XGROUP")
		).toHaveLength(4);
		expect(redis.call.mock.calls.slice(-2)[0]?.slice(-4)).toEqual([
			"message",
			JSON.stringify(message),
			"only",
			"audit-logger",
		]);
	});

	it("should log the entries its length guard trimmed", async () => {
		const { journal } = setup(async (name) =>
			name === "XTRIM" ? 7 : name === "EXISTS" ? 1 : "OK"
		);
		const warn = jest.spyOn(logger, "warn").mockImplementation(() => logger);

		await journal.append(createMockMessage("payload"), ["trader-trainer"]);

		expect(warn).toHaveBeenCalledWith("Journal length guard trimmed entries", {
			context: { topic: "test.topic", trimmed: 7 },
		});
	});

	it("should not reject an append whose length guard failed", async () => {
		const { journal } = setup(async (name) => {
			if (name === "XTRIM") {
				throw new Error("timeout");
			}
			return name === "EXISTS" ? 1 : "OK";
		});
		const warn = jest.spyOn(logger, "warn").mockImplementation(() => logger);

		await expect(
			journal.append(createMockMessage("payload"), ["trader-trainer"])
		).resolves.toBeUndefined();
		expect(warn).toHaveBeenCalledWith(
			"Journal length guard failed, trimmed at the next publish",
			expect.anything()
		);
	});

	it("should write on a connection of its own, apart from XACK", async () => {
		const writer = {
			call: jest.fn(async (_command: string, ..._args: any[]) => "9-0"),
			sadd: jest.fn(async (..._args: any[]) => 1),
			disconnect: jest.fn<(...args: any[]) => any>(),
		};
		const opened = jest.fn(() => writer as never);
		const { redis, journal } = setup(undefined, {
			openWriteRedis: opened,
		});

		await journal.append(createMockMessage("a"), ["trader-trainer"]);
		await journal.append(createMockMessage("b"), ["trader-trainer"]);
		await journal.ack(GROUP, "1-0");
		journal.close();

		expect(opened).toHaveBeenCalledTimes(1);
		expect(writer.call.mock.calls.map(([name]) => name)).toEqual([
			"XGROUP",
			"XADD",
			"XTRIM",
			"XGROUP",
			"XADD",
			"XTRIM",
		]);
		expect(writer.sadd).toHaveBeenCalledTimes(2);
		expect(redis.call.mock.calls.map(([name]) => name)).toEqual(["XACK"]);
		expect(redis.sadd).not.toHaveBeenCalled();
		await Promise.resolve();
		expect(writer.disconnect).toHaveBeenCalledTimes(1);
	});

	it("should read with BLOCK on a connection of its own, and close it", async () => {
		const blocking = {
			call: jest.fn(async (..._args: any[]) => null),
			disconnect: jest.fn<(...args: any[]) => any>(),
		};
		const { redis, journal: blocked } = setup(
			async (name) => (name === "XINFO" ? [] : "OK"),
			{
				openBlockingRedis: () => blocking as never,
			}
		);

		await blocked.readNew(GROUP, "c", 100, 1000);
		await blocked.readNew(GROUP, "c", 100, 1000);
		blocked.close();

		expect(blocking.call).toHaveBeenCalledWith(
			"XREADGROUP",
			"GROUP",
			"trader-trainer",
			"c",
			"COUNT",
			"100",
			"BLOCK",
			"1000",
			"STREAMS",
			"p:journal:test.topic",
			">"
		);
		expect(blocking.disconnect).toHaveBeenCalledTimes(1);
		// Only the one-off gap check (XINFO) goes through the shared connection.
		expect(redis.call.mock.calls.map(([name]) => name)).toEqual([
			"XINFO",
			"XINFO",
		]);
	});

	it.each([
		["XREADGROUP", (j: RedisMessageJournal) => j.readNew(GROUP, "c", 5)],
		[
			"XPENDING",
			(j: RedisMessageJournal) =>
				j.claimDue(GROUP, "c", { floorMs: 1, dueAfterMs: () => 1 }, 5),
		],
	])(
		"should create the group again after NOGROUP on %s, and rethrow other errors",
		async (command, read) => {
			let lost = true;
			const { redis, journal } = setup(async (name) => {
				if (name === command && lost) {
					lost = false;
					throw new Error("NOGROUP No such key or consumer group");
				}
				return name === "XINFO" ? [] : "OK";
			});
			await journal.register(GROUP);

			await expect(read(journal)).resolves.toEqual([]);
			expect(
				redis.call.mock.calls
					.map(([name]) => name)
					.filter((name) => name !== "XINFO")
			).toEqual(["XGROUP", command, "XGROUP"]);
		}
	);

	// BUSYGROUP accepted, NOGROUP and "no such key" recovered: bus.spec and the cases above.
	it("should rethrow any other Redis error", async () => {
		const { journal } = setup(async () => {
			throw new Error("READONLY You can't write against a read only replica");
		});
		for (const call of [
			() => journal.register(GROUP),
			() => journal.readNew(GROUP, "c", 5),
			() =>
				journal.claimDue(GROUP, "c", { floorMs: 1, dueAfterMs: () => 1 }, 5),
			() => journal.lag(),
		]) {
			await expect(call()).rejects.toThrow("READONLY");
		}
	});

	it("should claim only due entries, one XCLAIM per min-idle value, in XPENDING order, skipping entries another replica took", async () => {
		const message = createMockMessage("payload");
		const { journal, redis } = setup(async (command, ...args) => {
			if (command === "XPENDING") {
				return [
					["1-0", "d", 20_000, 1],
					["2-0", "d", 20_000, 3],
					["3-0", "d", 20_000, 1],
					["4-0", "d", 20_000, 1],
					// Not due: idle below dueAfterMs(1).
					["5-0", "d", 0, 1],
				];
			}
			// Min-idle 1 claims 1-0 and 3-0 (4-0 was taken elsewhere); min-idle 3 claims 2-0.
			return args[3] === "1"
				? [
						["3-0", stored(message)],
						["1-0", stored(message)],
					]
				: [["2-0", stored(message)]];
		});

		const dueAfterMs = jest.fn((deliveries: number) => deliveries);
		const claimed = await journal.claimDue(
			GROUP,
			"c",
			{ floorMs: 0, dueAfterMs },
			10
		);

		expect(claimed.map((entry) => [entry.id, entry.deliveries])).toEqual([
			["1-0", 2],
			["2-0", 4],
			["3-0", 2],
		]);
		// One jitter draw per delivery count, shared by the filter and the XCLAIM.
		expect(dueAfterMs.mock.calls).toEqual([[1], [3]]);
		expect(redis.call).toHaveBeenCalledTimes(3);
		expect(redis.call).toHaveBeenCalledWith(
			"XCLAIM",
			"p:journal:test.topic",
			"trader-trainer",
			"c",
			"1",
			"1-0",
			"3-0",
			"4-0"
		);
	});

	it("should skip, acknowledge, count and log as error an entry trimmed while still pending", async () => {
		JOURNAL_TRIMMED_PENDING_TOTAL.reset();
		const { journal, redis } = setup(async (command) =>
			command === "XPENDING"
				? [
						["1-0", "c", 20_000, 1],
						["2-0", "c", 20_000, 1],
					]
				: [
						["1-0", null],
						["2-0", null],
					]
		);
		const error = jest.spyOn(logger, "error").mockImplementation(() => logger);

		await expect(
			journal.claimDue(GROUP, "c", { floorMs: 0, dueAfterMs: () => 0 }, 10)
		).resolves.toEqual([]);
		expect(redis.call).toHaveBeenCalledWith(
			"XACK",
			"p:journal:test.topic",
			"trader-trainer",
			"1-0",
			"2-0"
		);

		expect(
			(await JOURNAL_TRIMMED_PENDING_TOTAL.get()).values.find(
				(v) => v.labels.topic === "test.topic"
			)?.value
		).toBe(2);
		expect(error).toHaveBeenCalledWith(
			expect.stringContaining("trimmed"),
			expect.objectContaining({ entryId: "1-0", topic: "test.topic" })
		);
		error.mockRestore();
	});

	describe("entries trimmed before the group read them", () => {
		const gap = (
			added: number,
			length: number,
			read: number | null,
			last = "3-0",
			reply: unknown = null
		) =>
			setup(async (name, sub) =>
				name === "XINFO" && sub === "STREAM"
					? [
							"entries-added",
							added,
							"length",
							length,
							"first-entry",
							["10-0", []],
						]
					: name === "XINFO"
						? [
								[
									"name",
									"trader-trainer",
									"entries-read",
									read,
									"last-delivered-id",
									last,
								],
							]
						: name === "XREADGROUP"
							? reply
							: null
			);
		const counted = async () =>
			(await JOURNAL_TRIMMED_PENDING_TOTAL.get()).values.find(
				(v) => v.labels.topic === "test.topic"
			)?.value;

		it("should count the entries never read, once per group", async () => {
			JOURNAL_TRIMMED_PENDING_TOTAL.reset();
			const error = jest
				.spyOn(logger, "error")
				.mockImplementation(() => logger);
			const { journal, redis } = gap(10, 4, 2);

			await journal.readNew(GROUP, "c", 5);
			await journal.readNew(GROUP, "c", 5);

			expect(await counted()).toBe(4);
			expect(redis.call.mock.calls.filter(([n]) => n === "XINFO")).toHaveLength(
				2
			);
			error.mockRestore();
		});

		it.each([
			// Cursor already inside the gap: only the PEL branch counts the field-less entry.
			["the cursor is past the gap (PEL entry only)", 1, 10, 4, 6, "12-0"],
			["a never-read gap and a PEL entry add up", 5, 10, 4, 2, "3-0"],
		])(
			"should not count twice: %s",
			async (_name, total, added, length, read, last) => {
				JOURNAL_TRIMMED_PENDING_TOTAL.reset();
				const error = jest
					.spyOn(logger, "error")
					.mockImplementation(() => logger);
				const { journal } = gap(added, length, read, last, [
					["p:journal:test.topic", [["5-0", null]]],
				]);

				await journal.readNew(GROUP, "c", 5);

				expect(await counted()).toBe(total);
				error.mockRestore();
			}
		);

		it.each([
			["the group read what was trimmed", 10, 4, 6],
			["the group has no entries-read", 10, 4, null],
		])("should count nothing when %s", async (_name, added, length, read) => {
			JOURNAL_TRIMMED_PENDING_TOTAL.reset();
			const { journal } = gap(added, length, read);

			await journal.readNew(GROUP, "c", 5);

			expect(await counted()).toBeUndefined();
		});
	});

	describe("lag", () => {
		const info = (extra: unknown[]) => [
			"name",
			"trader-trainer",
			"last-delivered-id",
			`${NOW - 5000}-0`,
			...extra,
		];

		it.each([
			[
				"count the pending and unread entries and age the oldest of them",
				[3, [2, `${NOW - 60_000}-0`], [[`${NOW - 4000}-0`, []]]],
				{ pending: 5, oldestPendingAgeMs: 60_000 },
			],
			[
				"report an empty group as no backlog",
				[0, [0, null], []],
				{ pending: 0, oldestPendingAgeMs: 0 },
			],
		])("should %s", async (_name, [lag, pending, unread], backlog) => {
			const { journal } = setup(async (name) =>
				name === "XINFO"
					? [info(["lag", lag])]
					: name === "XPENDING"
						? pending
						: unread
			);

			await expect(journal.lag()).resolves.toEqual([
				{ topic: "test.topic", service: "trader-trainer", ...backlog },
			]);
		});

		it.each([
			["a topic whose stream is gone", null, "ERR no such key"],
			["a group gone since XINFO", [info(["lag", 0])], "NOGROUP"],
		])("should skip %s", async (_name, groups, error) => {
			const { journal } = setup(async (name) => {
				if (name === "XINFO" && groups) {
					return groups;
				}
				throw new Error(error);
			});

			await expect(journal.lag()).resolves.toEqual([]);
		});
	});
});

describe("openJournalWriter", () => {
	function fakeClient() {
		let onReady: () => void = () => undefined;
		const writer = {
			call: jest.fn<(...args: any[]) => any>(),
			sadd: jest.fn<(...args: any[]) => any>(),
			disconnect: jest.fn(),
			once: (_event: "ready", cb: () => void) => {
				onReady = cb;
			},
		};
		const duplicate = jest.fn<(options: object) => typeof writer>(() => writer);
		return { writer, duplicate, ready: () => onReady() };
	}

	it("should open a writer without offline queue and resolve only once it is ready", async () => {
		const { writer, duplicate, ready } = fakeClient();
		let resolved = false;
		const opening = openJournalWriter({ duplicate }).then((w) => {
			resolved = true;
			return w;
		});

		await Promise.resolve();
		expect(resolved).toBe(false);
		ready();

		expect(await opening).toBe(writer);
		expect(duplicate).toHaveBeenCalledWith(
			expect.objectContaining({ enableOfflineQueue: false })
		);
	});

	it("should reject and disconnect when the writer never becomes ready", async () => {
		jest.useFakeTimers();
		try {
			const { writer, duplicate } = fakeClient();
			const opening = openJournalWriter({ duplicate });
			const assertion = expect(opening).rejects.toThrow("not ready");
			jest.advanceTimersByTime(JOURNAL_WRITE_OPTIONS.commandTimeout);
			await assertion;
			expect(writer.disconnect).toHaveBeenCalled();
		} finally {
			jest.useRealTimers();
		}
	});
});
