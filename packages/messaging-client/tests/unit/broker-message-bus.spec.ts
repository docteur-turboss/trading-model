import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from "@jest/globals";

import BusClient from "../../src/broker-message";
import { DeadStreams } from "../../src/bus/dead-streams";
import { RedisMessageJournal } from "../../src/bus/redis-journal";
import { StreamRedis } from "../fixtures/stream-redis";

const TOPIC = "training.model.published";
const DLQ_TOPIC = "dlq.entry.added";

function broker() {
	const redis = new StreamRedis();
	const journal = new RedisMessageJournal({ redis, keyPrefix: "p" });
	const bus = new BusClient({
		journal,
		instanceId: "i-1" as never,
		serviceName: "model-evaluator" as never,
	});
	return { redis, journal, bus };
}

/** A payload no topic schema accepts, from a publisher allowed on the topic. */
function publishInvalid(
	journal: RedisMessageJournal,
	topic: string,
	publisher: string
) {
	return new BusClient({
		journal,
		instanceId: "i-1" as never,
		serviceName: publisher as never,
	}).publish(topic as never, { not: "valid" });
}

/** Runs the consumer loops on the fake clock, then stops them. */
async function drain(bus: BusClient) {
	await jest.advanceTimersByTimeAsync(100);
	const stopped = bus.stop();
	await jest.advanceTimersByTimeAsync(100);
	await stopped;
}

describe("BusClient on the bus (ADR-0073)", () => {
	beforeEach(() => {
		jest.useFakeTimers();
	});
	afterEach(() => {
		jest.useRealTimers();
	});

	it("should publish as this service, with the ids given and no delivery block unless asked", async () => {
		const { redis, journal, bus } = broker();
		await journal.register({ topic: TOPIC as never, service: "audit-logger" });

		await bus.publish(
			TOPIC as never,
			{ a: 1 },
			{ correlationId: "c" as never }
		);

		const [[, fields]] =
			redis.streams.get(journal.stream(TOPIC))?.entries ?? [];
		const { metadata } = JSON.parse(fields[1] as string);
		expect(metadata).toMatchObject({
			topic: TOPIC,
			eventType: TOPIC,
			schemaVersion: "1.0.0",
			publisher: { serviceName: "model-evaluator", instanceId: "i-1" },
			correlationId: "c",
		});
		expect(metadata).not.toHaveProperty("delivery");
	});

	it("should dead-letter a rejected payload and publish dlq.entry.added", async () => {
		const { redis, journal, bus } = broker();
		await journal.register({
			topic: DLQ_TOPIC as never,
			service: "audit-logger",
		});
		const handle = jest.fn(async () => undefined);
		await bus.subscribe([TOPIC] as never, handle);

		await publishInvalid(journal, TOPIC, "trader-trainer");
		await drain(bus);

		const [dead] = await new DeadStreams(journal).list(TOPIC);
		expect(handle).not.toHaveBeenCalled();
		expect(dead?.reason).toBe("REJECTED_BY_SUBSCRIBER");
		const events = redis.streams
			.get(journal.stream(DLQ_TOPIC))
			?.entries.map(([, fields]) => JSON.parse(fields[1] as string).payload);
		expect(events).toEqual([
			{
				entryId: dead?.id,
				topic: TOPIC,
				reason: "REJECTED_BY_SUBSCRIBER",
				actor: null,
			},
		]);
	});

	it("should not publish an event for a dead letter of a DLQ topic", async () => {
		const { redis, journal, bus } = broker();
		await bus.subscribe([DLQ_TOPIC] as never, async () => undefined);

		await publishInvalid(journal, DLQ_TOPIC, "audit-logger");
		await drain(bus);

		expect(await new DeadStreams(journal).length(DLQ_TOPIC)).toBe(1);
		expect(redis.streams.get(journal.stream(DLQ_TOPIC))?.entries).toHaveLength(
			1
		);
	});

	it("should start the consumer on the attempt after Redis refused it", async () => {
		const { journal, bus } = broker();
		const register = jest
			.spyOn(journal, "register")
			.mockRejectedValueOnce(new Error("WRONGPASS invalid password"));

		await bus.subscribe([TOPIC] as never, async () => undefined);
		await jest.advanceTimersByTimeAsync(5000);
		expect(register).toHaveBeenCalledTimes(2);

		await publishInvalid(journal, TOPIC, "trader-trainer");
		await drain(bus);
		expect(await new DeadStreams(journal).length(TOPIC)).toBe(1);
	});
});
