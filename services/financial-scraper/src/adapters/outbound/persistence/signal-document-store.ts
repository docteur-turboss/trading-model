import type { Pool, RowDataPacket } from "mysql2";
import type { CountedDocument } from "../../../domain/aggregates";
import { ENRICHER } from "../../../domain/enrichment";
import type { SignalDocumentStorePort } from "../../../domain/ports/signal-document-store.port";
import { SIGNAL_BATCH_SIZE } from "./signal-store";

const INSERT_SQL =
	"INSERT INTO signal_documents (id, source_id, url, title, published_at, content_hash, language, enrichment_tool, enrichment_version, enrichment_result) VALUES ? ON DUPLICATE KEY UPDATE id = id";

const SELECT_SQL =
	"SELECT id, first_seen_at, enrichment_result FROM signal_documents WHERE (first_seen_at > ? OR (first_seen_at = ? AND id > ?)) ORDER BY first_seen_at, id LIMIT ?";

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
		for (let i = 0; i < rows.length; i += SIGNAL_BATCH_SIZE) {
			await db
				.promise()
				.query(INSERT_SQL, [rows.slice(i, i + SIGNAL_BATCH_SIZE)]);
		}
	},

	async findSince(since) {
		// Keyset pages: no statement reads more than SIGNAL_BATCH_SIZE rows, no document is skipped.
		const found: CountedDocument[] = [];
		let cursor: [Date, string] = [new Date(since), ""];
		while (true) {
			const [rows] = await db
				.promise()
				.query<RowDataPacket[]>(SELECT_SQL, [
					cursor[0],
					cursor[0],
					cursor[1],
					SIGNAL_BATCH_SIZE,
				]);
			for (const row of rows) {
				found.push({
					...row.enrichment_result,
					id: row.id,
					firstSeenAt: row.first_seen_at.getTime(),
				});
			}
			if (rows.length < SIGNAL_BATCH_SIZE) {
				return found;
			}
			const last = rows[rows.length - 1];
			cursor = [last.first_seen_at, last.id];
		}
	},
});
