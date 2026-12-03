import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import { MongoClient } from "mongodb";
import { AuditRepository } from "../../src/adapters/outbound/persistence/audit-repository";

/** `AUDIT_SCALE_EVENTS=1000000` reproduces the 10^6 measurement of issue #566. */
const EVENTS = Number(process.env.AUDIT_SCALE_EVENTS ?? 100_000);
const BATCH = 10_000;
const T0 = Date.now() - 3 * 3_600_000;

async function timed<T>(run: () => Promise<T>): Promise<[T, number]> {
	const start = performance.now();
	const result = await run();
	return [result, Math.round(performance.now() - start)];
}

describe("AuditRepository reads at scale — real MongoDB", () => {
	let client: MongoClient;

	beforeAll(async () => {
		client = await MongoClient.connect(process.env.TEST_MONGO_URI as string);
	});

	afterAll(async () => {
		await client.close();
	});

	it("should serve stats and an unfiltered page without scanning the collection", async () => {
		const db = client.db(`audit-scale-${Date.now()}`);
		const events = db.collection("audit_events");
		// As on an upgraded trail: the N-1 index exists before the new one.
		await events.createIndex({ chainSequence: 1 }, { unique: true });
		await new AuditRepository(db).ensureIndexes();
		for (let from = 0; from < EVENTS; from += BATCH) {
			await events.insertMany(
				Array.from({ length: Math.min(BATCH, EVENTS - from) }, (_, k) => {
					const i = from + k;
					return {
						receivedAt: new Date(T0 + i * 100),
						ttl: new Date(T0 + 3650 * 86_400_000),
						dataHash: `h${i}`,
						previousHash: `h${i - 1}`,
						chainSequence: i + 1,
						metadata: {
							topic: `topic-${i % 7}`,
							eventType: "test.event",
							publisher: `svc-${i % 3}`,
							instanceId: "i-1",
							messageId: `m${i}`,
						},
						payload: { i },
					};
				})
			);
		}

		// The warm-up of the first repository ran on an empty collection: boot a fresh one.
		const repository = new AuditRepository(db);
		await repository.ensureIndexes();

		const [, aggregationMs] = await timed(() =>
			events
				.aggregate([{ $group: { _id: "$metadata.topic", n: { $sum: 1 } } }])
				.toArray()
		);
		const [first, firstMs] = await timed(() => repository.getStats());
		const [second, secondMs] = await timed(() => repository.getStats());
		const [page, pageMs] = await timed(() =>
			repository.query({ withTotal: true } as never)
		);
		console.info(
			`events=${EVENTS} full $group=${aggregationMs}ms getStats cold=${firstMs}ms warm=${secondMs}ms unfiltered page=${pageMs}ms`
		);

		expect(first.totalEvents).toBe(EVENTS);
		expect(Object.values(first.eventsByTopic).reduce((a, b) => a + b, 0)).toBe(
			EVENTS
		);
		expect(first.eventsByTopic["topic-0" as never]).toBe(Math.ceil(EVENTS / 7));
		expect(first.eventsByPublisher["svc-2" as never]).toBe(
			Math.floor(EVENTS / 3)
		);
		expect(first.dateRange).toEqual({
			earliest: new Date(T0),
			latest: new Date(T0 + (EVENTS - 1) * 100),
		});
		expect(second.eventsByTopic).toEqual(first.eventsByTopic);
		expect(page.total).toBe(EVENTS);

		// Filtered page: index order (no SORT stage), documents read close to the limit.
		for (const filter of [
			{ "metadata.topic": "topic-3" },
			{ "metadata.publisher": "svc-1" },
		]) {
			const plan = await events
				.find(filter)
				.sort({ chainSequence: -1 })
				.limit(101)
				.explain("executionStats");
			expect(JSON.stringify(plan.queryPlanner.winningPlan)).not.toContain(
				'"SORT"'
			);
			expect(plan.executionStats.totalDocsExamined).toBeLessThanOrEqual(101);
		}
		// Old, wide date range: only the page is fetched, in index order.
		await db.command({ profile: 2 });
		const dated = await repository.query({
			dateRange: {
				start: new Date(T0),
				end: new Date(T0 + (EVENTS / 2) * 100),
			},
		} as never);
		await db.command({ profile: 0 });
		const profile = await db
			.collection("system.profile")
			.findOne({ "command.find": "audit_events" });
		expect(dated.docs).toHaveLength(100);
		expect(profile?.docsExamined).toBeLessThanOrEqual(101);
		expect(profile?.hasSortStage).toBeUndefined();
		await db.dropDatabase();
	}, 600_000);
});
