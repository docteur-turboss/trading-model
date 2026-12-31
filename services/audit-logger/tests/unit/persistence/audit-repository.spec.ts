import { beforeEach, describe, expect, it } from "@jest/globals";
import {
	isDeadLetterError,
	isUnavailableError,
} from "@trading-model/messaging-client/shared/errors";
import type { Pool } from "mysql2/promise";
import { buildAuditDocument } from "../../../src/adapters/outbound/persistence/audit-document-builder";
import { AuditRepository } from "../../../src/adapters/outbound/persistence/audit-repository";
import { fn } from "../../helpers/mock";

const envelope = (id: string, payload: unknown = { n: 1 }) => ({
	metadata: {
		topic: "market.data",
		messageId: id,
		emittedAt: "2026-12-01T00:00:00.000Z",
		publisher: { serviceName: "financial-scraper", instanceId: "fs-1" },
	},
	payload,
});

const row = (sequence: number) => ({
	chain_sequence: sequence,
	received_at: new Date("2026-12-01T00:00:00.000Z"),
	expires_at: new Date("2031-12-01T00:00:00.000Z"),
	data_hash: `hash-${sequence}`,
	previous_hash: "",
	topic: "market.data",
	event_type: "market.data",
	publisher: "financial-scraper",
	instance_id: "fs-1",
	message_id: `m-${sequence}`,
	correlation_id: null,
	payload: null,
});

describe("buildAuditDocument", () => {
	it.each([
		{ topic: "t" },
		{ topic: "t", messageId: "m", correlationId: "c".repeat(256) },
	])("dead-letters a permanent error at once: %#", (metadata) => {
		let error: unknown;
		try {
			buildAuditDocument({ metadata }, 1);
		} catch (caught) {
			error = caught;
		}
		expect(isDeadLetterError(error)).toBe(true);
	});

	it("counts code points, not UTF-16 units, against VARCHAR(255)", () => {
		const build = (messageId: string) =>
			buildAuditDocument({ metadata: { topic: "t", messageId } }, 1);
		expect(build("😀".repeat(255)).metadata.messageId).toBe("😀".repeat(255));
		expect(() => build("😀".repeat(256))).toThrow("exceeds 255 characters");
	});
});

describe("AuditRepository", () => {
	let connection: {
		query: ReturnType<typeof fn>;
		release: ReturnType<typeof fn>;
	};
	let pool: {
		query: ReturnType<typeof fn>;
		getConnection: ReturnType<typeof fn>;
	};
	let repository: AuditRepository;
	/** Answers of the held connection: lock, recorded ids, head; then INSERT and release. */
	const answer = (
		held: number,
		recorded: string[] = [],
		head?: { chain_sequence: number; data_hash: string }
	) => {
		connection.query
			.mockResolvedValueOnce([[{ held }]])
			.mockResolvedValueOnce([recorded.map((message_id) => ({ message_id }))])
			.mockResolvedValueOnce([head ? [head] : []]);
	};
	const inserted = () =>
		connection.query.mock.calls.find(([sql]) =>
			String(sql).startsWith("INSERT")
		)?.[1][0] as unknown[][];

	beforeEach(() => {
		connection = { query: fn().mockResolvedValue([[]]), release: fn() };
		pool = {
			query: fn().mockResolvedValue([[]]),
			getConnection: fn().mockResolvedValue(connection),
		};
		repository = new AuditRepository(pool as unknown as Pool);
	});

	describe("insert", () => {
		it("chains the events after the head in one INSERT under the lock, then releases it", async () => {
			answer(1, [], { chain_sequence: 7, data_hash: "h7" });

			await Promise.all([
				repository.insert(buildAuditDocument(envelope("a"), 30)),
				repository.insert(buildAuditDocument(envelope("b"), 30)),
			]);

			const rows = inserted();
			expect(rows.map((r) => [r[0], r[9]])).toEqual([
				[8, "a"],
				[9, "b"],
			]);
			expect(rows[0][4]).toBe("h7");
			expect(rows[1][4]).toBe(rows[0][3]);
			expect(rows[0][11]).toBe('{"n":1}');
			await new Promise((resolve) => setImmediate(resolve));
			expect(connection.query).toHaveBeenLastCalledWith("DO RELEASE_LOCK(?)", [
				"audit_chain_head",
			]);
			expect(connection.release).toHaveBeenCalledTimes(1);
		});

		it("starts the chain at 1 and stores no payload as NULL", async () => {
			answer(1);

			await repository.insert(
				buildAuditDocument({ ...envelope("a"), payload: undefined }, 30)
			);

			const [first] = inserted();
			expect(first[0]).toBe(1);
			expect(first[4]).toBe("");
			expect(first[11]).toBeNull();
		});

		it("records a redelivered or repeated messageId once", async () => {
			answer(1, ["a"]);

			await Promise.all([
				repository.insert(buildAuditDocument(envelope("a"), 30)),
				repository.insert(buildAuditDocument(envelope("b"), 30)),
				repository.insert(buildAuditDocument(envelope("b"), 30)),
			]);

			expect(inserted().map((r) => r[9])).toEqual(["b"]);
		});

		it("rejects when the lock is not acquired in time, without inserting", async () => {
			connection.query.mockResolvedValueOnce([[{ held: 0 }]]);

			await expect(
				repository.insert(buildAuditDocument(envelope("a"), 30))
			).rejects.toThrow("Failed to persist audit event");
			expect(inserted()).toBeUndefined();
			expect(connection.release).toHaveBeenCalledTimes(1);
		});

		it.each([
			["ECONNREFUSED", true],
			["ER_PARSE_ERROR", false],
		])("flags the driver error %s as unavailable: %s", async (code, down) => {
			pool.getConnection.mockRejectedValueOnce(
				Object.assign(new Error("driver"), { code })
			);
			const failure = await repository
				.insert(buildAuditDocument(envelope("a"), 30))
				.catch((err: unknown) => err);
			expect(isUnavailableError(failure)).toBe(down);
		});

		it("keeps inserting after a failed batch", async () => {
			pool.getConnection.mockRejectedValueOnce(new Error("ECONNREFUSED"));
			await expect(
				repository.insert(buildAuditDocument(envelope("a"), 30))
			).rejects.toThrow("Failed to persist audit event");

			answer(1);
			await repository.insert(buildAuditDocument(envelope("b"), 30));
			expect(inserted().map((r) => r[9])).toEqual(["b"]);
		});

		it("retries a failed batch row by row: only the invalid row is rejected", async () => {
			const stored: unknown[][] = [];
			connection.query.mockImplementation(async (sql: unknown, args: any) => {
				if (String(sql).startsWith("SELECT GET_LOCK")) {
					return [[{ held: 1 }]];
				}
				if (String(sql).startsWith("INSERT")) {
					if (args[0].some((r: unknown[]) => r[9] === "bad")) {
						throw new Error("invalid row");
					}
					stored.push(...args[0]);
				}
				return [[]];
			});
			const [a, bad, c] = ["a", "bad", "c"].map((id) =>
				repository.insert(buildAuditDocument(envelope(id), 30))
			);

			await expect(bad).rejects.toThrow("Failed to persist audit event");
			await Promise.all([a, c]);
			expect(stored.map((r) => r[9])).toEqual(["a", "c"]);
		});

		it("rejects without queueing once the pending queue is full", async () => {
			pool.getConnection.mockReturnValue(new Promise(() => undefined));
			for (let i = 0; i < 1100; i++) {
				repository
					.insert(buildAuditDocument(envelope(`m${i}`), 30))
					.catch(() => undefined);
			}

			await expect(
				repository.insert(buildAuditDocument(envelope("late"), 30))
			).rejects.toThrow("Audit write queue is full");
		});
	});

	describe("query", () => {
		it("filters, pages on chain_sequence and counts when asked", async () => {
			pool.query
				.mockResolvedValueOnce([[row(9), row(8), row(7)]])
				.mockResolvedValueOnce([[{ n: 12 }]]);

			const page = await repository.query({
				topic: "market.data" as never,
				correlationId: "c-1" as never,
				actor: "op-01",
				dateRange: { start: new Date(0), end: new Date(1) },
				before: 10,
				limit: 2 as never,
				withTotal: true,
			});

			const [sql, values] = pool.query.mock.calls[0];
			expect(sql).toBe(
				"SELECT /*+ MAX_EXECUTION_TIME(10000) */ * FROM audit_events WHERE topic = ? AND correlation_id = ? AND actor = ? AND received_at >= ? AND received_at <= ? AND chain_sequence < ? ORDER BY chain_sequence DESC LIMIT ?"
			);
			expect(values).toEqual([
				"market.data",
				"c-1",
				"op-01",
				new Date(0),
				new Date(1),
				10,
				3,
			]);
			expect(pool.query.mock.calls[1][0]).toBe(
				"SELECT /*+ MAX_EXECUTION_TIME(10000) */ COUNT(*) AS n FROM audit_events WHERE topic = ? AND correlation_id = ? AND actor = ? AND received_at >= ? AND received_at <= ?"
			);
			expect(page).toMatchObject({ total: 12, nextCursor: 8, limit: 2 });
			expect(page.docs.map((d) => d.chainSequence)).toEqual([9, 8]);
			expect(page.docs[0].metadata).toEqual({
				topic: "market.data",
				eventType: "market.data",
				publisher: "financial-scraper",
				instanceId: "fs-1",
				messageId: "m-9",
			});
		});

		it("counts the whole trail from the primary key without a filter", async () => {
			pool.query
				.mockResolvedValueOnce([[row(1)]])
				.mockResolvedValueOnce([[{ n: "5" }]]);

			const page = await repository.query({ withTotal: true });

			expect(pool.query.mock.calls[1][0]).toContain(
				"MAX(chain_sequence) - MIN(chain_sequence) + 1"
			);
			expect(page).toMatchObject({ total: 5, nextCursor: null, limit: 100 });
		});

		it("finds an event by messageId", async () => {
			pool.query
				.mockResolvedValueOnce([
					[{ ...row(3), payload: '{"a":1}', correlation_id: "c" }],
				])
				.mockResolvedValueOnce([[]]);

			await expect(repository.findById("m-3")).resolves.toMatchObject({
				payload: { a: 1 },
				metadata: { correlationId: "c" },
			});
			await expect(repository.findById("none")).resolves.toBeNull();
		});
	});
});
