import { Limit } from "@trading-model/primitives/primitives/page-number";
import type { Collection } from "mongodb";

import {
	type AuditEventDocument,
	type AuditEventQuery,
	buildAuditEventFilter,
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

export class AuditQuerier {
	constructor(private readonly _collection: Collection<AuditEventDocument>) {}

	async query(query: AuditEventQuery): Promise<AuditPage> {
		const limit = Limit.of(query.limit ?? 100, 1000);
		const filter = buildAuditEventFilter(query);
		// Keyset on the unique `chainSequence` index: the cost of a page does not grow with the trail.
		// A date range is bounded on `chainSequence` too: only then does the planner
		// check `receivedAt` on the keys of (chainSequence, receivedAt), before any fetch.
		const before =
			query.before ?? (query.dateRange ? Number.MAX_SAFE_INTEGER : undefined);
		const pageFilter =
			before === undefined
				? filter
				: { ...filter, chainSequence: { $lt: before } };

		const [fetched, total] = await Promise.all([
			this._collection
				.find(pageFilter)
				.sort({ chainSequence: -1 })
				.limit(limit + 1) // one extra document tells whether another page exists
				.toArray(),
			// Opt-in: countDocuments is O(n) on a broad filter.
			// No filter: the collection counter, not a scan (estimate, exact once TTL settles).
			query.withTotal === true
				? Object.keys(filter).length === 0
					? this._collection.estimatedDocumentCount()
					: this._collection.countDocuments(filter)
				: undefined,
		]);

		const hasMore = fetched.length > limit;
		const docs = hasMore ? fetched.slice(0, limit) : fetched;
		return {
			docs,
			...(total === undefined ? {} : { total }),
			nextCursor: hasMore ? docs[limit - 1].chainSequence : null,
			limit,
		};
	}

	async findById(messageId: string): Promise<AuditEventDocument | null> {
		return await this._collection.findOne({ "metadata.messageId": messageId });
	}
}
