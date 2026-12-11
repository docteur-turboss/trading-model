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
 * A page, newest first. `nextCursor` is the `chainSequence` to send back as
 * `before` for the next page (null on the last one); `total` only when asked for.
 */
export interface AuditPage {
	docs: AuditEventDocument[];
	total?: number;
	nextCursor: number | null;
	limit: number;
}

/**
 * Events in the trail, from the primary key alone: the chain is contiguous
 * (retention removes its oldest end only), so exact while it holds.
 */
export async function countAll(pool: Pool): Promise<number> {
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
		const page = buildAuditEventFilter(query);
		if (query.before !== undefined) {
			page.conditions.push("chain_sequence < ?");
			page.values.push(query.before);
		}

		const [[fetched], total] = await Promise.all([
			this._pool.query<AuditEventRow[]>(
				`SELECT * FROM ${EVENTS_TABLE}${whereOf(page)} ORDER BY chain_sequence DESC LIMIT ?`,
				[...page.values, limit + 1] // one extra row tells whether another page exists
			),
			// Opt-in: COUNT(*) is O(n) on a broad filter.
			query.withTotal === true ? this._count(filter) : undefined,
		]);

		const hasMore = fetched.length > limit;
		const docs = (hasMore ? fetched.slice(0, limit) : fetched).map(eventOf);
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
			`SELECT COUNT(*) AS n FROM ${EVENTS_TABLE}${whereOf(filter)}`,
			filter.values
		);
		return Number(row.n);
	}

	async findById(messageId: string): Promise<AuditEventDocument | null> {
		const [[row]] = await this._pool.query<AuditEventRow[]>(
			`SELECT * FROM ${EVENTS_TABLE} WHERE message_id = ?`,
			[messageId]
		);
		return row ? eventOf(row) : null;
	}
}
