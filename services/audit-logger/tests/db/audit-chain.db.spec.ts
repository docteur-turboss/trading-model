import { beforeEach, describe, expect, it } from "@jest/globals";
import type { Db } from "mongodb";
import { MongoChainState } from "../../src/adapters/outbound/persistence/audit-chain-reader";
import { buildAuditDocument } from "../../src/adapters/outbound/persistence/audit-document-builder";
import {
	type AuditEventDocument,
	AuditRepository,
} from "../../src/adapters/outbound/persistence/audit-repository";
import { computeAuditHash } from "../../src/domain/audit-chain";
import { chainAuditOf, envelope, mongoClient } from "./fixtures";

/** The chain as anyone holding the database (an auditor, a restore) sees it. */
async function storedChain(db: Db): Promise<AuditEventDocument[]> {
	return db
		.collection<AuditEventDocument>("audit_events")
		.find({}, { projection: { _id: 0 } })
		.sort({ chainSequence: 1 })
		.toArray();
}

describe("audit hash chain stored in MongoDB", () => {
	const client = mongoClient();
	let db: Db;
	let name: string;
	let repository: AuditRepository;
	const chainAudit = () => chainAuditOf(client(), name);

	beforeEach(async () => {
		name = `audit-chain-${Date.now()}`;
		db = client().db(name);
		repository = new AuditRepository(db);
		await repository.ensureIndexes();
	});

	it("can be verified again from the stored events, with or without correlationId", async () => {
		await repository.insert(buildAuditDocument(envelope(1), 30));
		await repository.insert(buildAuditDocument(envelope(2, "corr-2"), 30));
		await repository.insert(buildAuditDocument(envelope(3), 30));
		await repository.insert(buildAuditDocument(envelope(4, "corr-4"), 30));

		const chain = await storedChain(db);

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


	it("verifies the events audit-logger wrote, then resumes from its checkpoint", async () => {
		for (let i = 1; i <= 5; i++) {
			await repository.insert(
				buildAuditDocument(envelope(i, i % 2 ? undefined : `c-${i}`), 30)
			);
		}

		expect(await chainAudit().runCycle()).toMatchObject({
			count: 5,
			broken: null,
		});
		expect(await new MongoChainState(db).load()).toMatchObject({
			verified: { chainSequence: 5 },
		});

		await repository.insert(buildAuditDocument(envelope(6), 30));
		expect(await chainAudit().runCycle()).toMatchObject({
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

		expect((await chainAudit().verify("full")).broken).toBeNull();
	});

	it("finds an event changed in the database", async () => {
		for (let i = 1; i <= 3; i++) {
			await repository.insert(buildAuditDocument(envelope(i), 30));
		}
		await db
			.collection("audit_events")
			.updateOne({ chainSequence: 2 }, { $set: { "payload.price": 1 } });

		expect((await chainAudit().verify("full")).broken).toBe(
			"chainSequence 2: dataHash does not match the stored content"
		);
	});
});
