import { Limit } from "@trading-model/primitives/primitives";
import type { Pool, RowDataPacket } from "mysql2/promise";
import {
	type AuditEventRow,
	EVENTS_TABLE,
	eventOf,
} from "./audit-chain-reader";
import {
	type AuditEventDocument,
	type AuditEventQuery,
	buildAuditEventFilter,
	whereOf,
} from "./filter-builder";

/**
 * MySQL aborts an API read after 10 s (the HTTP callers give up then). A per-statement
 * hint, not a session setting: the pool also serves chain writes and verification reads.
 */
const READ_TIMEOUT_HINT = "/*+ MAX_EXECUTION_TIME(10000) */";

/** An event as the API sends it: `_id` is its chain sequence, as a string. */
export type StoredAuditEvent = AuditEventDocument & { _id: string };

const storedOf = (row: AuditEventRow): StoredAuditEvent => ({
	_id: String(row.chain_sequence),
	...eventOf(row),
});

/**
 * A page, newest first. `nextCursor` is the `chainSequence` to send back as
 * `before` for the next page (null on the last one); `total` only when asked for.
 */
export interface AuditPage {
	docs: StoredAuditEvent[];
	total?: number;
	nextCursor: number | null;
	limit: number;
}

/**
 * Events in the trail, from the primary key alone: the chain is contiguous
 * (retention removes its oldest end only), so exact while it holds.
 */
async function countAll(pool: Pool): Promise<number> {
	const [[row]] = await pool.query<RowDataPacket[]>(
		`SELECT COALESCE(MAX(chain_sequence) - MIN(chain_sequence) + 1, 0) AS n FROM ${EVENTS_TABLE}`
	);
	return Number(row.n);
}

export class AuditQuerier {
	constructor(private readonly _pool: Pool) {}

	async query(query: AuditEventQuery): Promise<AuditPage> {
		const limit = Limit.of(query.limit ?? 100, 1000);
		const filter = buildAuditEventFilter(query);
		// Keyset on the primary key: the cost of a page does not grow with the trail.
		const page = {
			conditions: [...filter.conditions],
			values: [...filter.values],
		};
		if (query.before !== undefined) {
			page.conditions.push("chain_sequence < ?");
			page.values.push(query.before);
		}

		const [[fetched], total] = await Promise.all([
			this._pool.query<AuditEventRow[]>(
				`SELECT ${READ_TIMEOUT_HINT} * FROM ${EVENTS_TABLE}${whereOf(page)} ORDER BY chain_sequence DESC LIMIT ?`,
				[...page.values, limit + 1] // one extra row tells whether another page exists
			),
			// Opt-in: COUNT(*) is O(n) on a broad filter.
			query.withTotal === true ? this._count(filter) : undefined,
		]);

		const hasMore = fetched.length > limit;
		const docs = (hasMore ? fetched.slice(0, limit) : fetched).map(storedOf);
		return {
			docs,
			...(total === undefined ? {} : { total }),
			nextCursor: hasMore ? docs[limit - 1].chainSequence : null,
			limit,
		};
	}

	private async _count(
		filter: ReturnType<typeof buildAuditEventFilter>
	): Promise<number> {
		if (filter.conditions.length === 0) {
			return countAll(this._pool);
		}
		const [[row]] = await this._pool.query<RowDataPacket[]>(
			`SELECT ${READ_TIMEOUT_HINT} COUNT(*) AS n FROM ${EVENTS_TABLE}${whereOf(filter)}`,
			filter.values
		);
		return Number(row.n);
	}

	async findById(messageId: string): Promise<StoredAuditEvent | null> {
		const [[row]] = await this._pool.query<AuditEventRow[]>(
			`SELECT * FROM ${EVENTS_TABLE} WHERE message_id = ?`,
			[messageId]
		);
		return row ? storedOf(row) : null;
	}
}
