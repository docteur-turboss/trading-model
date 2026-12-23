import type { Pool, RowDataPacket } from "mysql2";
import {
	jsonQuarantineStore,
	type QuarantineStore,
} from "../../../domain/ports/quarantine-store.port";

/** Ban deadlines of one quarantine table in MySQL `source_quarantine` (migration 019). */
export const createMySqlQuarantineStore = (
	db: Pool,
	scope: string
): QuarantineStore =>
	jsonQuarantineStore({
		async get() {
			const [rows] = await db
				.promise()
				.query<RowDataPacket[]>(
					"SELECT deadlines FROM source_quarantine WHERE scope = ?",
					[scope]
				);
			return rows[0]?.deadlines;
		},
		async set(deadlines) {
			await db
				.promise()
				.query(
					"INSERT INTO source_quarantine (scope, deadlines) VALUES (?, ?) AS new ON DUPLICATE KEY UPDATE deadlines = new.deadlines",
					[scope, deadlines]
				);
		},
	});
