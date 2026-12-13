import type { Pool, RowDataPacket } from "mysql2";
import { ENRICHER } from "../../../domain/enrichment";
import type { SignalDocumentStorePort } from "../../../domain/ports/signal-document-store.port";

const INSERT_SQL =
	"INSERT INTO signal_documents (id, source_id, url, title, published_at, content_hash, language, enrichment_tool, enrichment_version, enrichment_result) VALUES ? ON DUPLICATE KEY UPDATE id = id";

const SELECT_SQL =
	"SELECT id, first_seen_at, enrichment_result FROM signal_documents WHERE first_seen_at >= ? ORDER BY first_seen_at, id";

/** Documents on the MySQL `signal_documents` table (migration 014). */
export const createMySqlSignalDocumentStore = (
	db: Pool
): SignalDocumentStorePort => ({
	async save(documents) {
		if (documents.length === 0) {
			return;
		}
		const rows = documents.map((doc) => [
			doc.id,
			doc.sourceId,
			doc.url,
			doc.title,
			doc.publishedAt === null ? null : new Date(doc.publishedAt),
			doc.contentHash,
			doc.language,
			ENRICHER.tool,
			ENRICHER.version,
			JSON.stringify(doc.enrichment),
		]);
		await db.promise().query(INSERT_SQL, [rows]);
	},

	async findSince(since) {
		const [rows] = await db
			.promise()
			.query<RowDataPacket[]>(SELECT_SQL, [new Date(since)]);
		return rows.map((row) => ({
			...row.enrichment_result,
			id: row.id,
			firstSeenAt: row.first_seen_at.getTime(),
		}));
	},
});
