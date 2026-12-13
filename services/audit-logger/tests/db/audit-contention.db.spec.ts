import { describe, expect, it } from "@jest/globals";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { buildAuditDocument } from "../../src/adapters/outbound/persistence/audit-document-builder";
import { AuditRepository } from "../../src/adapters/outbound/persistence/audit-repository";
import { auditDb, chainAuditOf, envelope, poolOf } from "./fixtures";

const PER_WRITER = 40;

/** No gap, no duplicate chain_sequence, and the verifier accepts the chain. */
async function expectIntactChain(pool: Pool, expected: number): Promise<void> {
	const [rows] = await pool.query<RowDataPacket[]>(
		"SELECT chain_sequence FROM audit_events ORDER BY chain_sequence"
	);
	expect(rows.map((row) => Number(row.chain_sequence))).toEqual(
		Array.from({ length: expected }, (_, i) => i + 1)
	);
	expect(await chainAuditOf(pool).verify("full")).toMatchObject({
		broken: null,
	});
}

describe("audit chain with concurrent writers (ADR-0050)", () => {
	const db = auditDb();

	it.each([2, 5])(
		"chains every event of %i replicas once, without a fork",
		async (n) => {
			const pools = Array.from({ length: n }, poolOf);
			try {
				const repos = pools.map((pool) => new AuditRepository(pool));
				const results = await Promise.allSettled(
					repos.flatMap((repo, w) =>
						Array.from({ length: PER_WRITER }, (_, i) =>
							repo.insert(buildAuditDocument(envelope(w * 1000 + i), 30))
						)
					)
				);

				expect(results.filter((r) => r.status === "rejected")).toEqual([]);
				await expectIntactChain(db(), n * PER_WRITER);
			} finally {
				await Promise.all(pools.map((pool) => pool.end()));
			}
		},
		120_000
	);

	it("waits while another replica holds the head lock, then chains after it", async () => {
		const holder = await db().getConnection();
		try {
			await holder.query("SELECT GET_LOCK('audit_chain_head', 5)");
			const write = new AuditRepository(db()).insert(
				buildAuditDocument(envelope(1), 30)
			);
			await new Promise((resolve) => setTimeout(resolve, 500));
			const [[before]] = await db().query<RowDataPacket[]>(
				"SELECT COUNT(*) AS n FROM audit_events"
			);
			expect(Number(before.n)).toBe(0);

			await holder.query("DO RELEASE_LOCK('audit_chain_head')");
			await write;
			await expectIntactChain(db(), 1);
		} finally {
			holder.release();
		}
	});
});
