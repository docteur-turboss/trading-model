import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { DateRange } from "@trading-model/primitives/date-range";
import {
	CorrelationId,
	InstanceId,
	MessageId,
	ServiceId,
	Topic,
} from "@trading-model/primitives/primitives";
import {
	type AuditEventDocument,
	AuditRepository,
} from "../../../src/adapters/outbound/persistence/audit-repository";
import { cursorOf, fn } from "../../helpers/mock";

const MOCK_COLLECTION = {
	insertMany: fn(),
	findOne: fn(),
	find: fn(),
	createIndexes: fn(),
	updateOne: fn(),
	estimatedDocumentCount: fn(),
	aggregate: fn(),
	countDocuments: fn(),
};
const MOCK_DB = { collection: fn().mockReturnValue(MOCK_COLLECTION) };

function makeEvent(
	overrides: Partial<AuditEventDocument> = {}
): AuditEventDocument {
	return {
		receivedAt: new Date(),
		ttl: new Date(Date.now() + 90 * 86_400_000),
		dataHash: "abc123",
		metadata: {
			topic: Topic.of("test-topic"),
			eventType: "test.event" as any,
			publisher: ServiceId.of("test-service"),
			instanceId: InstanceId.of("instance-1"),
			messageId: MessageId.of("msg-1"),
			correlationId: CorrelationId.of("corr-1"),
		},
		payload: { key: "value" },
		...overrides,
	} as AuditEventDocument;
}

describe("AuditRepository", () => {
	let repository: AuditRepository;

	beforeEach(() => {
		jest.clearAllMocks();
		MOCK_COLLECTION.find.mockReturnValue(cursorOf());
		MOCK_COLLECTION.findOne.mockResolvedValue(null);
		MOCK_COLLECTION.updateOne.mockResolvedValue({ matchedCount: 1 });
		repository = new AuditRepository(MOCK_DB as any);
	});

	describe("ensureIndexes", () => {
		it("should create the 7 indexes in one call", async () => {
			MOCK_COLLECTION.createIndexes.mockResolvedValue([]);

			await repository.ensureIndexes();

			expect(MOCK_COLLECTION.createIndexes).toHaveBeenCalledWith([
				{ key: { "metadata.correlationId": 1, chainSequence: -1 } },
				{ key: { "metadata.publisher": 1, chainSequence: -1 } },
				{ key: { "metadata.topic": 1, chainSequence: -1 } },
				{ key: { receivedAt: -1 } },
				{ key: { chainSequence: -1, receivedAt: -1 } },
				{ key: { "metadata.messageId": 1 }, unique: true },
				{ key: { ttl: 1 }, expireAfterSeconds: 0 },
				{ key: { chainSequence: 1 }, unique: true },
			]);
			expect(MOCK_DB.collection).toHaveBeenCalledWith("audit_events");
			expect(MOCK_COLLECTION.aggregate).not.toHaveBeenCalled();
		});
	});

	describe("insert", () => {
		const bulkError = (index: number, keyPattern: object) => ({
			writeErrors: [{ index, code: 11000, keyPattern }],
		});
		const withId = (n: number) =>
			makeEvent({
				metadata: {
					...makeEvent().metadata,
					messageId: MessageId.of(`m-${n}`),
				},
			});

		it("should insertMany the chained event, stored as hashed", async () => {
			MOCK_COLLECTION.insertMany.mockResolvedValue({});
			const event = makeEvent();

			await repository.insert(event);

			expect(MOCK_COLLECTION.insertMany).toHaveBeenCalledTimes(1);
			// Stored as hashed: an undefined field must not become null.
			expect(MOCK_COLLECTION.insertMany).toHaveBeenCalledWith([event], {
				ignoreUndefined: true,
				ordered: true,
			});
			expect(event.previousHash).toBe("");
			expect(event.chainSequence).toBe(1);
			expect(event.dataHash.length).toBeGreaterThan(0);
		});

		it("should chain concurrent inserts in one batch under one lease", async () => {
			const batches: AuditEventDocument[][] = [];
			MOCK_COLLECTION.insertMany.mockImplementation(async (docs: any) => {
				batches.push(docs.map((d: any) => ({ ...d })));
				return {};
			});

			await Promise.all([1, 2, 3].map((n) => repository.insert(withId(n))));

			const stored = batches.flat();
			expect(stored.map((d) => d.chainSequence)).toEqual([1, 2, 3]);
			expect(stored[1].previousHash).toBe(stored[0].dataHash);
			expect(stored[2].previousHash).toBe(stored[1].dataHash);
			// The tail stays in memory while the lease is held.
			expect(MOCK_COLLECTION.findOne).toHaveBeenCalledTimes(1);
			// Acquire once, release once: not per event.
			expect(MOCK_COLLECTION.updateOne.mock.calls.length).toBeLessThanOrEqual(
				2 + batches.length
			);
		});

		it("should retry the batch when another replica took the sequence", async () => {
			MOCK_COLLECTION.insertMany
				.mockRejectedValueOnce(bulkError(0, { chainSequence: 1 }))
				.mockResolvedValueOnce({});

			await repository.insert(makeEvent());

			expect(MOCK_COLLECTION.insertMany).toHaveBeenCalledTimes(2);
			// The tail is read again after the collision.
			expect(MOCK_COLLECTION.findOne).toHaveBeenCalledTimes(2);
		});

		it("should give up after repeated sequence conflicts", async () => {
			MOCK_COLLECTION.insertMany.mockRejectedValue(
				bulkError(0, { chainSequence: 1 })
			);

			await expect(repository.insert(makeEvent())).rejects.toThrow(
				"Failed to persist audit event"
			);
			expect(MOCK_COLLECTION.insertMany).toHaveBeenCalledTimes(5);
		});

		it("should wait while another replica holds the lease", async () => {
			MOCK_COLLECTION.updateOne
				.mockRejectedValueOnce({ code: 11000 })
				.mockResolvedValue({ matchedCount: 1 });
			MOCK_COLLECTION.insertMany.mockResolvedValue({});

			await repository.insert(makeEvent());
			await new Promise((resolve) => setImmediate(resolve));

			// 2 acquire attempts + 1 release
			expect(MOCK_COLLECTION.updateOne).toHaveBeenCalledTimes(3);
			expect(MOCK_COLLECTION.insertMany).toHaveBeenCalledTimes(1);
		});

		it("should re-acquire when the lease was taken over before a batch", async () => {
			MOCK_COLLECTION.insertMany.mockImplementationOnce(async () => {
				// A second batch is queued while the first is written.
				void repository.insert(withId(9));
				return {};
			});
			MOCK_COLLECTION.insertMany.mockResolvedValue({});
			// acquire ok, renew refused (taken over), acquire ok, release
			MOCK_COLLECTION.updateOne
				.mockResolvedValueOnce({})
				.mockResolvedValueOnce({ matchedCount: 0 })
				.mockResolvedValue({ matchedCount: 1 });

			await repository.insert(withId(1));
			await new Promise((resolve) => setTimeout(resolve, 50));

			expect(MOCK_COLLECTION.insertMany).toHaveBeenCalledTimes(2);
			expect(MOCK_COLLECTION.findOne).toHaveBeenCalledTimes(2);
		});

		it("should hand the lease over after the max hold time", async () => {
			jest.useFakeTimers();
			try {
				const calls: string[] = [];
				MOCK_COLLECTION.updateOne.mockImplementation(
					async (_f: any, u: any) => {
						calls.push(u.$set.expiresAt.getTime() === 0 ? "release" : "lease");
						return { matchedCount: 1 };
					}
				);
				MOCK_COLLECTION.insertMany.mockImplementation(async () => {
					calls.push("batch");
					if (calls.filter((c) => c === "batch").length === 1) {
						jest.setSystemTime(Date.now() + 3000);
						void repository.insert(withId(2));
					}
					return {};
				});

				const first = repository.insert(withId(1));
				await jest.advanceTimersByTimeAsync(500);
				await first;

				// release between the two batches, so a waiter can take a turn
				expect(calls.slice(0, 4)).toEqual([
					"lease",
					"batch",
					"release",
					"lease",
				]);
			} finally {
				jest.useRealTimers();
			}
		});

		it("should reject without queueing once the pending queue is full", async () => {
			MOCK_COLLECTION.updateOne.mockReturnValue(new Promise(() => undefined));
			for (let n = 0; n < 1000; n++) {
				void repository.insert(withId(n));
			}

			await expect(repository.insert(withId(1000))).rejects.toThrow(
				"Audit write queue is full"
			);
		});

		it("should reject only the writes that waited LEASE_WAIT_MS for the lease", async () => {
			jest.useFakeTimers();
			try {
				MOCK_COLLECTION.updateOne.mockRejectedValue({ code: 11000 });
				MOCK_COLLECTION.insertMany.mockResolvedValue({});

				const old = repository.insert(withId(1));
				const oldResult = old.then(
					() => "ok",
					(e: Error) => e.message
				);
				await jest.advanceTimersByTimeAsync(29_000);
				const recent = repository.insert(withId(2));
				await jest.advanceTimersByTimeAsync(2000);
				expect(await oldResult).toBe("Audit chain lease not acquired in time");

				// The recent write is still queued and goes through once the lease is free.
				MOCK_COLLECTION.updateOne.mockResolvedValue({ matchedCount: 1 });
				await jest.advanceTimersByTimeAsync(1000);
				await expect(recent).resolves.toBeUndefined();
				expect(MOCK_COLLECTION.insertMany).toHaveBeenCalledTimes(1);
			} finally {
				jest.useRealTimers();
			}
		});

		it.each([
			bulkError(1, { "metadata.messageId": 1 }),
			// A bulk write error may name the index in its message only.
			{
				writeErrors: [{ index: 1, code: 11000, errmsg: "metadata.messageId" }],
			},
		])(
			"should not record a redelivered message twice and go on",
			async (error) => {
				MOCK_COLLECTION.insertMany
					.mockRejectedValueOnce(error)
					.mockResolvedValueOnce({});

				await expect(
					Promise.all([1, 2, 3].map((n) => repository.insert(withId(n))))
				).resolves.toBeDefined();
				expect(MOCK_COLLECTION.insertMany).toHaveBeenCalledTimes(2);
				// Event 3 was re-chained right after event 1.
				const retried = MOCK_COLLECTION.insertMany.mock.calls[1][0] as any[];
				expect(retried).toHaveLength(1);
				expect(retried[0].chainSequence).toBe(2);
			}
		);

		it("should keep inserting after a failed insert", async () => {
			MOCK_COLLECTION.insertMany
				.mockRejectedValueOnce(new Error("DB error"))
				.mockResolvedValueOnce({});

			await expect(repository.insert(makeEvent())).rejects.toThrow(
				"Failed to persist audit event"
			);
			await expect(repository.insert(makeEvent())).resolves.toBeUndefined();
		});
	});

	describe("query", () => {
		const START = new Date("2024-01-01");
		const END = new Date("2024-12-31");

		it("should apply filters and count them when asked", async () => {
			MOCK_COLLECTION.find.mockReturnValue(cursorOf([makeEvent()]));
			MOCK_COLLECTION.countDocuments.mockResolvedValue(1);

			const result = await repository.query({
				topic: "test-topic" as any,
				publisher: "test-service" as any,
				correlationId: "corr-1" as any,
				limit: 10 as any,
				withTotal: true,
			});

			expect(MOCK_COLLECTION.countDocuments).toHaveBeenCalledWith({
				"metadata.topic": "test-topic",
				"metadata.publisher": "test-service",
				"metadata.correlationId": "corr-1",
			});
			expect(result).toMatchObject({
				docs: [expect.any(Object)],
				nextCursor: null,
				limit: 10,
				total: 1,
			});
		});

		it.each([
			[START, END, { $gte: START, $lte: END }],
			[START, undefined, { $gte: START }],
			[undefined, END, { $lte: END }],
		])("should apply the date range %s - %s", async (start, end, expected) => {
			await repository.query({ dateRange: new DateRange(start, end) });

			const [[filter]] = MOCK_COLLECTION.find.mock.calls as any;
			expect(filter.receivedAt).toStrictEqual(expected);
		});

		it("should cap the limit and use the collection counter without a filter", async () => {
			const result = await repository.query({
				limit: 5000 as any,
				withTotal: true,
			});

			expect(MOCK_COLLECTION.estimatedDocumentCount).toHaveBeenCalled();
			expect(result).toMatchObject({ docs: [], limit: 1000 });
			await expect(repository.query({})).resolves.toMatchObject({ limit: 100 });
		});
	});

	describe("getStats", () => {
		function mockDateRange(oldest: Date | null, newest: Date | null) {
			const page = (receivedAt: Date | null) =>
				cursorOf(receivedAt ? [{ receivedAt }] : []);
			MOCK_COLLECTION.find
				.mockReturnValueOnce(page(oldest))
				.mockReturnValueOnce(page(newest));
		}
		const mockBreakdown = (facets: object) =>
			MOCK_COLLECTION.aggregate.mockReturnValueOnce(cursorOf([facets]));

		it("should return statistics from counters, indexed range and a cached breakdown", async () => {
			MOCK_COLLECTION.estimatedDocumentCount.mockResolvedValue(10);
			mockBreakdown({
				topics: [
					{ _id: "topic-a", count: 6 },
					{ _id: "topic-b", count: 4 },
				],
				publishers: [{ _id: "svc-a", count: 10 }],
			});
			mockDateRange(new Date("2024-01-01"), new Date("2024-12-31"));

			const stats = await repository.getStats();

			expect(stats).toMatchObject({
				totalEvents: 10,
				eventsByTopic: { "topic-a": 6, "topic-b": 4 },
				eventsByPublisher: { "svc-a": 10 },
				dateRange: {
					earliest: new Date("2024-01-01"),
					latest: new Date("2024-12-31"),
				},
			});

			// Bounded to a window: the pipeline starts with a `receivedAt` $match.
			expect(MOCK_COLLECTION.aggregate.mock.calls[0][0][0]).toMatchObject({
				$match: { receivedAt: { $gte: expect.any(Date) } },
			});

			mockDateRange(new Date("2024-01-01"), new Date("2025-01-01"));
			const again = await repository.getStats();

			expect(MOCK_COLLECTION.aggregate).toHaveBeenCalledTimes(1);
			expect(again.eventsByTopic).toEqual(stats.eventsByTopic);
			expect(again.dateRange.latest).toEqual(new Date("2025-01-01"));
		});

		it("should handle an empty collection", async () => {
			MOCK_COLLECTION.estimatedDocumentCount.mockResolvedValue(0);
			mockBreakdown({ topics: [], publishers: [] });
			mockDateRange(null, null);

			const stats = await repository.getStats();

			expect(stats.dateRange.earliest).toBeNull();
			expect(stats.dateRange.latest).toBeNull();
		});
	});
});
