import { beforeEach, describe, expect, it } from "@jest/globals";
import type { Pool, RowDataPacket } from "mysql2/promise";
import {
	type AuditEventRow,
	eventOf,
	MySqlChainState,
} from "../../src/adapters/outbound/persistence/audit-chain-reader";
import { buildAuditDocument } from "../../src/adapters/outbound/persistence/audit-document-builder";
import {
	type AuditEventDocument,
	AuditRepository,
} from "../../src/adapters/outbound/persistence/audit-repository";
import { computeAuditHash } from "../../src/domain/audit-chain";
import { auditDb, chainAuditOf, envelope } from "./fixtures";

/** The chain as anyone holding the database (an auditor, a restore) sees it. */
async function storedChain(pool: Pool): Promise<AuditEventDocument[]> {
	const [rows] = await pool.query<AuditEventRow[]>(
		"SELECT * FROM audit_events ORDER BY chain_sequence"
	);
	return rows.map(eventOf);
}

describe("audit hash chain stored in MySQL", () => {
	const db = auditDb();
	let repository: AuditRepository;

	beforeEach(() => {
		repository = new AuditRepository(db());
	});

	it("can be verified again from the stored events, with or without correlationId", async () => {
		await repository.insert(buildAuditDocument(envelope(1), 30));
		await repository.insert(buildAuditDocument(envelope(2, "corr-2"), 30));
		await repository.insert(buildAuditDocument(envelope(3), 30));
		await repository.insert(buildAuditDocument(envelope(4, "corr-4"), 30));

		const chain = await storedChain(db());

		expect(chain.map((event) => event.chainSequence)).toEqual([1, 2, 3, 4]);
		let previous = "";
		for (const event of chain) {
			expect(event.previousHash).toBe(previous);
			expect(
				computeAuditHash({
					receivedAt: event.receivedAt,
					metadata: event.metadata,
					payload: event.payload,
					previousHash: event.previousHash,
					chainSequence: event.chainSequence,
				})
			).toBe(event.dataHash);
			previous = event.dataHash;
		}
		expect(chain[0].metadata).not.toHaveProperty("correlationId");
	});

	it("records a redelivered message once", async () => {
		await repository.insert(buildAuditDocument(envelope(1), 30));
		await repository.insert(buildAuditDocument(envelope(1), 30));

		expect(await storedChain(db())).toHaveLength(1);
	});

	it("verifies the events audit-logger wrote, then resumes from its checkpoint", async () => {
		for (let i = 1; i <= 5; i++) {
			await repository.insert(
				buildAuditDocument(envelope(i, i % 2 ? undefined : `c-${i}`), 30)
			);
		}

		expect(await chainAuditOf(db()).runCycle()).toMatchObject({
			count: 5,
			broken: null,
		});
		expect(await new MySqlChainState(db()).load()).toMatchObject({
			verified: { chainSequence: 5 },
		});

		await repository.insert(buildAuditDocument(envelope(6), 30));
		expect(await chainAuditOf(db()).runCycle()).toMatchObject({
			count: 1,
			broken: null,
		});
	});

	it("keeps the chain intact when a string or key holds a lone surrogate or a bad date", async () => {
		await repository.insert(
			buildAuditDocument(
				{
					...envelope(1, "corr-\ud800"),
					payload: { reason: "halt \ud800", "key-\udfff": [{ at: "\udc00" }] },
				},
				30
			)
		);

		const { metadata } = envelope(2);
		await repository.insert(
			buildAuditDocument(
				{ metadata: { ...metadata, emittedAt: "not a date" } },
				30
			)
		);

		expect((await chainAuditOf(db()).verify("full")).broken).toBeNull();
	});

	it("finds an event changed in the database", async () => {
		for (let i = 1; i <= 3; i++) {
			await repository.insert(buildAuditDocument(envelope(i), 30));
		}
		await db().query<RowDataPacket[]>(
			`UPDATE audit_events SET payload = JSON_SET(payload, '$.price', 1) WHERE chain_sequence = 2`
		);

		expect((await chainAuditOf(db()).verify("full")).broken).toBe(
			"chainSequence 2: dataHash does not match the stored content"
		);
	});
});
