import { describe, expect, it, jest } from "@jest/globals";
import {
	context,
	propagation,
	ROOT_CONTEXT,
	SpanStatusCode,
	type Tracer,
	trace,
} from "@opentelemetry/api";
import {
	NoopLogger,
	setLogger,
} from "@trading-model/contracts/logger-registry";
import type { Message } from "@trading-model/contracts/message-types";
import { DurationMs, ServiceId } from "@trading-model/primitives/primitives";
import { logger } from "@trading-model/runtime-http/logger";
import * as backoff from "../../../src/bus/backoff";
import { BusConsumer } from "../../../src/bus/consumer";
import { DeadStreams } from "../../../src/bus/dead-streams";
import {
	BUS_DEAD_LETTERS,
	HANDLER_DURATION_SECONDS,
	JOURNAL_PENDING_ENTRIES,
	MESSAGES_DELIVERED_TOTAL,
	MESSAGES_DLQ_TOTAL,
	MESSAGES_UNROUTED_TOTAL,
	PUBLISH_FAILURES_TOTAL,
	PUBLISHER_REJECTED_TOTAL,
} from "../../../src/bus/metrics";
import { publishToBus } from "../../../src/bus/publisher";
import { RedisMessageJournal } from "../../../src/bus/redis-journal";
import { deadLetterError, unavailableError } from "../../../src/shared/errors";
import { createMockMessage } from "../../fixtures/broker.fixture";
import { StreamRedis } from "../../fixtures/stream-redis";

const TOPIC = "training.model.published";
const GROUP = { topic: TOPIC as never, service: "trader-trainer" };
const {
	messageId: _id,
	emittedAt: _at,
	...BASE
} = createMockMessage("x").metadata;
const METADATA: typeof BASE = {
	...BASE,
	topic: TOPIC as typeof BASE.topic,
	publisher: { ...BASE.publisher, serviceName: ServiceId.of("trader-trainer") },
};

function bus() {
	const redis = new StreamRedis();
	const journal = new RedisMessageJournal({ redis, keyPrefix: "p" });
	return { redis, journal, streams: new DeadStreams(journal) };
}

const pendingList = (redis: StreamRedis) =>
	redis.streams.get(`p:journal:${TOPIC}`)?.groups.get(GROUP.service)?.pending;
const pendingOf = (redis: StreamRedis) => pendingList(redis)?.size;
const written = (redis: StreamRedis) =>
	redis.streams.get(`p:journal:${TOPIC}`)?.entries ?? [];

/** Starts the consumer, publishes `payloads`, waits for `done`, then stops it. */
async function run(
	c: BusConsumer,
	journal: RedisMessageJournal,
	done: () => boolean,
	...payloads: string[]
): Promise<void> {
	await c.start([TOPIC]);
	for (const payload of payloads) {
		await publishToBus(journal, payload, METADATA);
	}
	await until(done);
	await c.stop();
}

async function until(check: () => boolean): Promise<void> {
	for (let i = 0; i < 100 && !check(); i++) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe("publishToBus", () => {
	it("should write the message into the stream of a topic that has a group", async () => {
		const { journal, redis } = bus();
		await journal.register(GROUP);

		await publishToBus(journal, "payload", METADATA);

		const read = (at: number) =>
			JSON.parse(written(redis)[at]?.[1][1] as string) as Message;
		const first = read(0);
		expect(first.payload).toBe("payload");
		expect(first.metadata.messageId).toBeDefined();

		await publishToBus(journal, "again", {
			...METADATA,
			messageId: first.metadata.messageId,
		});
		expect(read(1).metadata.messageId).toBe(first.metadata.messageId);
	});

	it("should drop a message nobody subscribes to, and refuse it when a subscriber is required", async () => {
		const { journal, redis } = bus();
		const unrouted = jest.spyOn(MESSAGES_UNROUTED_TOTAL, "inc");

		await publishToBus(journal, "p", METADATA);
		expect(unrouted.mock.calls).toEqual([[{ topic: METADATA.topic }]]);
		unrouted.mockClear();
		await expect(
			publishToBus(journal, "p", {
				...METADATA,
				delivery: { requireSubscriber: true },
			} as never)
		).rejects.toMatchObject({
			message: expect.stringContaining("No subscriber"),
			httpStatus: 503,
		});

		expect(unrouted).not.toHaveBeenCalled();
		expect(redis.streams.size).toBe(0);
	});

	it.each(["OOM command not allowed", "READONLY"])(
		"should reject, count and not resend a write Redis refuses: %s",
		async (refusal) => {
			const { journal, redis } = bus();
			await journal.register(GROUP);
			redis.failures.set("XADD", new Error(refusal));
			const failures = jest.spyOn(PUBLISH_FAILURES_TOTAL, "inc");

			await expect(publishToBus(journal, "p", METADATA)).rejects.toThrow(
				refusal
			);
			expect(failures.mock.calls).toEqual([[{ topic: TOPIC }]]);
			failures.mockRestore();
			expect(written(redis)).toHaveLength(0);
		}
	);
});

describe("BusConsumer", () => {
	function consumer(
		handle: (message: Message, signal: AbortSignal) => Promise<void>,
		parts = bus(),
		onDeadLetter = jest.fn()
	) {
		return {
			...parts,
			onDeadLetter,
			consumer: new BusConsumer({
				journal: parts.journal,
				deadStreams: parts.streams,
				service: GROUP.service,
				handle,
				onDeadLetter,
			}),
		};
	}

	it("should reject and count a message published under a name the topic does not allow", async () => {
		const handled: unknown[] = [];
		const rejected = jest.spyOn(PUBLISHER_REJECTED_TOTAL, "inc");
		const {
			consumer: c,
			journal,
			redis,
		} = consumer(async (m) => {
			handled.push(m.payload);
		});
		await c.start([TOPIC]);
		await publishToBus(journal, "forged", {
			...METADATA,
			publisher: { ...METADATA.publisher, serviceName: "financial-scraper" },
		} as never);
		await until(() => rejected.mock.calls.length === 1);
		await c.stop();

		expect(handled).toEqual([]);
		expect(rejected.mock.calls[0]?.[0]).toEqual({
			topic: TOPIC,
			publisher: "financial-scraper",
		});
		expect(pendingOf(redis)).toBe(0);
		rejected.mockRestore();
	});

	it("should label an unknown publisher unknown and log its raw name", async () => {
		const rejected = jest.spyOn(PUBLISHER_REJECTED_TOTAL, "inc");
		const error = jest.spyOn(logger, "error").mockImplementation(() => logger);
		const { consumer: c, journal } = consumer(async () => undefined);
		await c.start([TOPIC]);
		await publishToBus(journal, "forged", {
			...METADATA,
			publisher: { ...METADATA.publisher, serviceName: "rogue-1" },
		} as never);
		await until(() => rejected.mock.calls.length === 1);
		await c.stop();

		expect(rejected.mock.calls[0]?.[0]).toEqual({
			topic: TOPIC,
			publisher: "unknown",
		});
		expect(error).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({
				context: expect.objectContaining({ publisher: "rogue-1" }),
			})
		);
		rejected.mockRestore();
		error.mockRestore();
	});

	it("should log a warn line when a handler fails", async () => {
		const warn = jest.spyOn(logger, "warn").mockImplementation(() => logger);
		const handle = jest.fn(async () => {
			throw new Error("boom");
		});
		const { consumer: c, journal } = consumer(handle);
		await c.start([TOPIC]);
		await publishToBus(journal, "p", METADATA);
		await until(() => warn.mock.calls.length >= 1);
		await c.stop();

		expect(warn).toHaveBeenCalledWith(
			"Bus handler failed",
			expect.objectContaining({
				context: expect.objectContaining({
					topic: TOPIC,
					service: GROUP.service,
					entryId: expect.any(String),
					deliveries: 1,
				}),
			})
		);
		warn.mockRestore();
	});

	it.each([
		["another topic", "market.trade.recent.fetch"],
		["no topic", undefined],
	])(
		"should dead-letter an entry whose metadata names %s than its stream",
		async (_name, topic) => {
			const handler = jest.fn(async () => undefined);
			const {
				consumer: c,
				journal,
				redis,
				streams,
				onDeadLetter,
			} = consumer(handler);
			await c.start([TOPIC]);
			const message = { metadata: { ...METADATA, topic }, payload: "a" };
			await redis.call(
				"XADD",
				journal.stream(TOPIC),
				"*",
				"message",
				JSON.stringify(message)
			);
			await until(() => onDeadLetter.mock.calls.length === 1);
			await c.stop();

			expect(handler).not.toHaveBeenCalled();
			expect(await streams.list(TOPIC)).toEqual([
				expect.objectContaining({
					reason: "invalid envelope: metadata.topic differs from the stream",
				}),
			]);
			expect(pendingOf(redis)).toBe(0);
		}
	);

	it("should run the handler in the publisher trace and count the delivery", async () => {
		MESSAGES_DELIVERED_TOTAL.reset();
		const traceparent =
			"00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
		const extracted = ROOT_CONTEXT.setValue(Symbol("span"), "publisher");
		const extract = jest
			.spyOn(propagation, "extract")
			.mockReturnValue(extracted);
		const withContext = jest.spyOn(context, "with");
		let handled = 0;
		const { consumer: c, journal } = consumer(async () => {
			handled++;
		});
		await c.start([TOPIC]);
		await publishToBus(journal, "a", { ...METADATA, traceparent });
		await until(() => handled === 1);
		await c.stop();
		jest.restoreAllMocks();

		// The handler runs in the context extracted from the published traceparent.
		expect(extract).toHaveBeenCalledWith(ROOT_CONTEXT, { traceparent });
		expect(withContext).toHaveBeenCalledWith(extracted, expect.any(Function));
		expect(
			(await MESSAGES_DELIVERED_TOTAL.get()).values.find(
				(v) => v.labels.topic === TOPIC && v.labels.status === "success"
			)?.value
		).toBe(1);
	});

	it("should handle a later entry while an earlier one is still slow, never claim the slow one again, and let stop() wait for it", async () => {
		const handled: unknown[] = [];
		let calls = 0;
		let release = () => {};
		const slow = new Promise<void>((resolve) => {
			release = resolve;
		});
		const {
			consumer: c,
			journal,
			redis,
		} = consumer(async (m) => {
			calls++;
			if (m.payload === "slow") {
				await slow;
			}
			handled.push(m.payload);
		});
		const claims = jest.spyOn(journal, "claimDue");
		await c.start([TOPIC]);
		await publishToBus(journal, "slow", METADATA);
		await until(() => calls === 1);
		// The fake Redis reports every pending entry as due: jump past the 2 s claim period.
		const before = claims.mock.calls.length;
		const now = Date.now();
		jest.spyOn(Date, "now").mockImplementation(() => now + 3000);
		await until(() => claims.mock.calls.length > before);
		expect(claims.mock.calls.length).toBeGreaterThan(before);
		jest.spyOn(Date, "now").mockRestore();
		await publishToBus(journal, "fast", METADATA);
		await until(() => handled.includes("fast"));

		expect(handled).toEqual(["fast"]);
		const stopped = c.stop();
		release();
		await stopped;
		expect(handled).toEqual(["fast", "slow"]);
		expect(calls).toBe(2);
		expect(pendingOf(redis)).toBe(0);
	});

	it("should not start a second handler while the first runs, with concurrency 1", async () => {
		const started: unknown[] = [];
		let release = () => {};
		const first = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { journal, streams } = bus();
		const c = new BusConsumer({
			journal,
			deadStreams: streams,
			service: GROUP.service,
			concurrency: 1,
			handle: async (m) => {
				started.push(m.payload);
				await first;
			},
		});
		await c.start([TOPIC]);
		await publishToBus(journal, "a", METADATA);
		await publishToBus(journal, "b", METADATA);
		await until(() => started.length > 1);
		expect(started).toEqual(["a"]);
		release();
		await until(() => started.length === 2);
		await c.stop();

		expect(started).toEqual(["a", "b"]);
	}, 20_000);

	it("should leave a failed message pending for its retry, its span in error and timed", async () => {
		const span = {
			recordException: jest.fn(),
			setStatus: jest.fn(),
			end: jest.fn(),
		};
		const startActiveSpan = jest.fn(
			(_name: string, fn: (s: typeof span) => unknown) => fn(span)
		);
		jest
			.spyOn(trace, "getTracer")
			.mockReturnValue({ startActiveSpan } as unknown as Tracer);
		HANDLER_DURATION_SECONDS.reset();
		const {
			consumer: c,
			journal,
			redis,
			streams,
		} = consumer(async () => {
			throw new Error("down");
		});
		await run(c, journal, () => pendingOf(redis) === 1, "a");
		jest.restoreAllMocks();

		expect(pendingOf(redis)).toBe(1);
		expect(await streams.length(TOPIC)).toBe(0);
		expect(startActiveSpan.mock.calls[0]?.[0]).toBe(`process ${TOPIC}`);
		expect(span.setStatus).toHaveBeenCalledWith({
			code: SpanStatusCode.ERROR,
			message: "down",
		});
		expect(span.end).toHaveBeenCalled();
		expect((await HANDLER_DURATION_SECONDS.get()).values).toContainEqual(
			expect.objectContaining({
				metricName: "mm_handler_duration_seconds_count",
				labels: { topic: TOPIC, service: GROUP.service },
				value: 1,
			})
		);
	});

	it.each([
		["holds the slot for the whole grace while the handler runs on", false],
		["frees the slot as soon as the aborted handler returns", true],
	])("should %s", async (_name, returnsOnAbort) => {
		// Long grace for the returning case: a slow runner cannot reach half of it by accident.
		const graceMs = returnsOnAbort ? 2000 : 500;
		jest.replaceProperty(backoff, "HANDLER_TIMEOUT_MS", DurationMs.of(50));
		jest.replaceProperty(backoff, "ABORT_GRACE_MS", DurationMs.of(graceMs));
		let signal: AbortSignal | undefined;
		const {
			consumer: c,
			journal,
			redis,
		} = consumer((_message, s) => {
			signal = s;
			return new Promise<void>((resolve) => {
				if (returnsOnAbort) {
					s?.addEventListener("abort", () => resolve());
				}
			});
		});
		await c.start([TOPIC]);
		await publishToBus(journal, "a", METADATA);
		await until(() => signal?.aborted === true);
		const startedAt = Date.now();
		await c.stop();
		const waited = Date.now() - startedAt;

		// stop() waits for the in-flight slots: still taken during the grace, free once the handler returned.
		if (returnsOnAbort) {
			expect(waited).toBeLessThan(graceMs / 2);
		} else {
			expect(waited).toBeGreaterThanOrEqual(400);
		}
		// Abandoned: counted as failed and left pending for its retry.
		expect(pendingOf(redis)).toBe(1);
		expect(
			(await MESSAGES_DELIVERED_TOTAL.get()).values.some(
				(v) => v.labels.status === "failed" && v.value >= 1
			)
		).toBe(true);
	});

	it("should dead-letter a rejected message and report it", async () => {
		MESSAGES_DLQ_TOTAL.reset();
		const {
			consumer: c,
			journal,
			redis,
			streams,
			onDeadLetter,
		} = consumer(async () => {
			throw deadLetterError("bad", { reason: "REJECTED_BY_SUBSCRIBER" });
		});
		const done = () => onDeadLetter.mock.calls.length === 1;
		await run(c, journal, done, "a");

		const [dead] = await streams.list(TOPIC);
		expect(dead).toMatchObject({
			group: GROUP.service,
			reason: "REJECTED_BY_SUBSCRIBER",
			attempts: 1,
		});
		expect(
			(await MESSAGES_DLQ_TOTAL.get()).values.find(
				(v) => v.labels.topic === TOPIC
			)?.value
		).toBe(1);
		expect(onDeadLetter).toHaveBeenCalledWith(
			GROUP,
			expect.anything(),
			"REJECTED_BY_SUBSCRIBER",
			dead?.id
		);
		expect(pendingOf(redis)).toBe(0);
	});

	it("should drop a non-JSON entry, dead-letter one without publisher and still handle the valid one", async () => {
		const handled: unknown[] = [];
		const parts = bus();
		const {
			consumer: c,
			journal,
			redis,
			streams,
		} = consumer(async (m) => {
			handled.push(m.payload);
		}, parts);
		await c.start([TOPIC]);
		await redis.call("XADD", journal.stream(TOPIC), "*", "message", "not-json");
		await redis.call("XADD", journal.stream(TOPIC), "*", "message", "{}");
		await publishToBus(journal, "ok", METADATA);
		await until(() => handled.length === 1 && pendingOf(redis) === 0);
		await c.stop();

		expect(handled).toEqual(["ok"]);
		expect(await streams.list(TOPIC)).toEqual([
			expect.objectContaining({
				reason: expect.stringContaining("publisher.serviceName"),
			}),
		]);
	});

	it.each([
		["on the last allowed attempt", 9, 1, 10, "MAX_RETRIES_EXCEEDED"],
		["past MAX_RETRIES without the handler", 10, 0, 11, "MAX_RETRIES_EXCEEDED"],
	])(
		"should dead-letter %s, counting deliveries of the pending list",
		async (_name, deliveries, calls, attempts, reason) => {
			const parts = bus();
			await parts.journal.register(GROUP);
			await publishToBus(parts.journal, "a", METADATA);
			const [read] = await parts.journal.readNew(GROUP, "mm", 1);
			const pending = pendingList(parts.redis)?.get(read?.id as string);
			(pending as { deliveries: number }).deliveries = deliveries;
			const handler = jest.fn(async () => {
				throw new Error("down");
			});
			const { consumer: c, onDeadLetter } = consumer(handler, parts);

			await c.start([TOPIC]);
			await until(() => onDeadLetter.mock.calls.length === 1);
			await c.stop();

			expect(handler).toHaveBeenCalledTimes(calls);
			expect(await parts.streams.list(TOPIC)).toEqual([
				expect.objectContaining({ attempts, reason }),
			]);
			expect(pendingOf(parts.redis)).toBe(0);
		}
	);

	it("should give back the delivery attempt of an unavailable dependency instead of dead-lettering", async () => {
		const parts = bus();
		await parts.journal.register(GROUP);
		await publishToBus(parts.journal, "a", METADATA);
		const [read] = await parts.journal.readNew(GROUP, "mm", 1);
		(
			pendingList(parts.redis)?.get(read?.id as string) as {
				deliveries: number;
			}
		).deliveries = 9;
		const refund = jest.spyOn(parts.journal, "refundDelivery");
		const handler = jest.fn(async () => {
			throw unavailableError("db down");
		});
		const { consumer: c, onDeadLetter } = consumer(handler, parts);

		await c.start([TOPIC]);
		await until(() => refund.mock.calls.length === 1);
		await c.stop();

		expect(refund.mock.calls[0]?.[3]).toBe(10);
		expect(onDeadLetter).not.toHaveBeenCalled();
		expect(await parts.streams.list(TOPIC)).toEqual([]);
	});

	it("should claim and handle an entry the retired message-manager read but never acknowledged (#1241)", async () => {
		const parts = bus();
		await parts.journal.register(GROUP);
		await publishToBus(parts.journal, "in-flight", METADATA);
		// Same stream and group as message-manager N-1, another consumer name.
		await parts.journal.readNew(GROUP, "message-manager-n-1", 1);
		const handled: unknown[] = [];
		const { consumer: c } = consumer(async (m) => {
			handled.push(m.payload);
		}, parts);

		await c.start([TOPIC]);
		await until(() => handled.length === 1 && pendingOf(parts.redis) === 0);
		await c.stop();

		expect(handled).toEqual(["in-flight"]);
		expect(pendingOf(parts.redis)).toBe(0);
	});

	it("should back off up to a ceiling after read errors, log once per outage and reset after a success", async () => {
		jest.useFakeTimers();
		jest.spyOn(Math, "random").mockReturnValue(0.5);
		const logger = {
			debug: jest.fn(),
			info: jest.fn(),
			warn: jest.fn(),
			error: jest.fn(),
		};
		setLogger(logger);
		const { consumer: c, journal } = consumer(async () => undefined);
		const t0 = Date.now();
		const calls: number[] = [];
		const outcomes = [..."RRRRRRRORO"];
		jest.spyOn(journal, "readNew").mockImplementation(async () => {
			calls.push(Date.now() - t0);
			const outcome = outcomes.shift();
			if (outcome === "R") {
				throw new Error("ECONNREFUSED");
			}
			await new Promise((resolve) => setTimeout(resolve, 1000));
			return [];
		});
		try {
			await c.start([TOPIC]);
			await jest.advanceTimersByTimeAsync(95_000);
			const stopping = c.stop();
			await jest.advanceTimersByTimeAsync(1000);
			await stopping;
		} finally {
			setLogger(NoopLogger);
			jest.restoreAllMocks();
			jest.useRealTimers();
		}

		expect(calls.slice(0, 10)).toEqual([
			0, 1000, 3000, 7000, 15_000, 31_000, 61_000, 91_000, 92_000, 93_000,
		]);
		expect(logger.error).toHaveBeenCalledTimes(2);
		expect(logger.info).toHaveBeenCalledTimes(2);
	});

	it("should only log a failed consumer prune", async () => {
		const { consumer: c, journal } = consumer(async () => undefined);
		const prune = jest
			.spyOn(journal, "pruneConsumers")
			.mockRejectedValueOnce(new Error("NOPERM"));

		await expect(
			(
				c as unknown as { _pruneConsumers(g: unknown[]): Promise<void> }
			)._pruneConsumers([GROUP, GROUP])
		).resolves.toBeUndefined();
		expect(prune).toHaveBeenCalledTimes(2);
	});

	it("should leave the entry pending when the dead stream write fails", async () => {
		const {
			consumer: c,
			journal,
			redis,
		} = consumer(async () => {
			throw deadLetterError("bad", { reason: "R" });
		});
		await c.start([TOPIC]);
		redis.failures.set("XACK", new Error("READONLY"));
		await publishToBus(journal, "a", METADATA);
		await until(() => redis.failures.size === 0);
		await c.stop();

		expect(pendingOf(redis)).toBe(1);
	});

	it("should publish the backlog of the topics it consumes only, not of a group of a dropped topic (issue #2479)", async () => {
		const { consumer: c, journal, redis } = consumer(async () => undefined);
		const dropped = "market.trade.recent.fetch" as never;
		await journal.register(GROUP);
		await journal.register({ ...GROUP, topic: dropped });
		const call = redis.call.bind(redis);
		jest
			.spyOn(redis, "call")
			.mockImplementation((...args) =>
				args.includes(journal.stream(dropped))
					? Promise.reject(new Error("NOPERM"))
					: call(...args)
			);

		await (
			c as unknown as { _publishLag(topics: string[]): Promise<void> }
		)._publishLag([TOPIC]);

		const series = (await JOURNAL_PENDING_ENTRIES.get()).values;
		expect(series.map((value) => value.labels.topic)).toEqual([TOPIC]);
	});

	it("should read lag and dead letters before the gauges, with no await from reset to the last set", async () => {
		const { consumer: c, journal, streams } = consumer(async () => undefined);
		const order: string[] = [];
		jest.spyOn(journal, "lag").mockImplementation(async () => {
			await Promise.resolve();
			order.push("lag");
			return [{ ...GROUP, pending: 1, oldestPendingAgeMs: 1000 }] as never;
		});
		jest.spyOn(streams, "length").mockImplementation(async () => {
			order.push("length");
			return 0;
		});
		for (const gauge of [JOURNAL_PENDING_ENTRIES, BUS_DEAD_LETTERS]) {
			jest
				.spyOn(gauge, "reset")
				.mockImplementation(() => void order.push("reset"));
			jest.spyOn(gauge, "set").mockImplementation(() => void order.push("set"));
		}
		const done = (
			c as unknown as { _publishLag(topics: string[]): Promise<void> }
		)._publishLag([TOPIC]);
		order.push("started");
		await done;
		jest.restoreAllMocks();

		expect(order.slice(0, 3).sort()).toEqual(["lag", "length", "started"]);
		// Everything after the first reset is synchronous: nothing else interleaves.
		expect(order.slice(3)).toEqual(["reset", "reset", "set", "set"]);
	});

	it("should keep the backlog gauges when the dead stream read fails", async () => {
		const { consumer: c, journal, streams } = consumer(async () => undefined);
		await journal.register(GROUP);
		jest.spyOn(streams, "length").mockRejectedValue(new Error("NOPERM"));

		await (
			c as unknown as { _publishLag(topics: string[]): Promise<void> }
		)._publishLag([TOPIC]);

		expect((await JOURNAL_PENDING_ENTRIES.get()).values).toHaveLength(1);
		expect((await BUS_DEAD_LETTERS.get()).values).toHaveLength(0);
	});
});

describe("DeadStreams", () => {
	async function dead() {
		const parts = bus();
		await parts.journal.register(GROUP);
		await parts.journal.register({ ...GROUP, service: "other" });
		await publishToBus(parts.journal, "a", METADATA);
		const [entry] = await parts.journal.readNew(GROUP, "c", 1);
		await parts.streams.deadLetter(
			GROUP,
			entry?.id as string,
			entry?.message as Message,
			"R",
			3
		);
		return parts;
	}

	it("should replay an entry to its group only and remove it", async () => {
		const { streams, journal } = await dead();
		const [letter] = await streams.list(TOPIC);

		expect(await streams.replay(TOPIC, "0-1")).toBe(false);
		expect(await streams.replay(TOPIC, letter?.id as string)).toBe(true);

		expect(await streams.length(TOPIC)).toBe(0);
		// "other" gets its original entry only: the replay is acked unread in its group.
		const other = { ...GROUP, service: "other" };
		expect(await journal.readNew(other, "c", 10)).toHaveLength(1);
		expect(await journal.readNew(GROUP, "c", 10)).toHaveLength(1);
	});

	it("should log the entries its length guard trimmed", async () => {
		const { streams, redis } = bus();
		const call = redis.call.bind(redis);
		jest
			.spyOn(redis, "call")
			.mockImplementation((name, ...args) =>
				name === "XTRIM" ? Promise.resolve(3) : call(name, ...args)
			);
		const warn = jest.spyOn(logger, "warn").mockImplementation(() => logger);

		await streams.deadLetter(GROUP, "1-0", createMockMessage("x"), "R", 1);

		expect(warn).toHaveBeenCalledWith(
			"Dead stream length guard trimmed entries",
			{ context: { topic: TOPIC, trimmed: 3 } }
		);
	});

	it("should refuse to replay a letter whose metadata names another topic", async () => {
		const { streams, redis } = bus();
		const message = createMockMessage("x");
		await streams.deadLetter(GROUP, "1-0", message, "R", 1);
		const [letter] = await streams.list(TOPIC);

		await expect(streams.replay(TOPIC, letter?.id as string)).rejects.toThrow(
			"metadata.topic differs"
		);

		expect(await streams.length(TOPIC)).toBe(1);
		expect([...redis.streams.values()].flatMap((s) => s.entries)).toHaveLength(
			1
		);
	});

	it("should page the list with an exclusive cursor, and delete an entry", async () => {
		const { streams } = bus();
		for (let i = 1; i <= 150; i++) {
			await streams.deadLetter(GROUP, `${i}-0`, createMockMessage("x"), "R", 1);
		}

		const first = await streams.list(TOPIC);
		const second = await streams.list(TOPIC, first[99]?.id);

		expect(first).toHaveLength(100);
		expect(second).toHaveLength(50);
		expect(new Set([...first, ...second].map((l) => l.id)).size).toBe(150);
		expect(await streams.delete(TOPIC, first[0]?.id as string)).toBe(true);
		expect(await streams.delete(TOPIC, "0-1")).toBe(false);
	});

	it("should trim entries older than 7 days on each dead letter", async () => {
		const { streams, redis } = bus();
		const call = jest.spyOn(redis, "call");
		jest.spyOn(Date, "now").mockReturnValue(1_000_000_000_000);

		try {
			await streams.deadLetter(GROUP, "1-0", createMockMessage("x"), "R", 1);
		} finally {
			jest.restoreAllMocks();
		}

		const minId = String(1_000_000_000_000 - 7 * 24 * 60 * 60 * 1000);
		const [, key, ...trim] = call.mock.calls[0] ?? [];
		expect(key).toBe(`p:dead:${TOPIC}`);
		expect(trim.slice(0, 3)).toEqual(["MINID", "~", minId]);
	});

	it("should throw when the transaction fails, so the entry stays pending", async () => {
		const { streams, redis } = bus();
		redis.failures.set("XACK", new Error("READONLY"));

		await expect(
			streams.deadLetter(GROUP, "1-0", createMockMessage("x"), "R", 1)
		).rejects.toThrow("Dead letter not stored");
	});
});
