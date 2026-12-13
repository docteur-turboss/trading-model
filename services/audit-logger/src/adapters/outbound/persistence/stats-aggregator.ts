import { getLogger } from "@trading-model/contracts/logger-registry";
import type { ServiceId, Topic } from "@trading-model/primitives/primitives";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { EVENTS_TABLE } from "./audit-chain-reader";
import { countAll } from "./audit-querier";
import type { AuditStats } from "./audit-repository";

/** Breakdowns cover this window only: a pass over the whole trail grows with its age. */
const WINDOW_MS = 24 * 60 * 60 * 1000;

/** Counts by `column` over the window (`received_at` index). */
async function countBy(
	pool: Pool,
	column: "topic" | "publisher"
): Promise<Record<string, number>> {
	const [rows] = await pool.query<RowDataPacket[]>(
		`SELECT ${column} AS k, COUNT(*) AS n FROM ${EVENTS_TABLE} WHERE received_at >= ? GROUP BY ${column}`,
		[new Date(Date.now() - WINDOW_MS)]
	);
	return Object.fromEntries(rows.map((row) => [row.k, Number(row.n)]));
}

/**
 * The per-topic and per-publisher counts need a pass over the last 24 h, so
 * they are computed at most once per `REFRESH_MS` and served from memory
 * (stale while refreshing, in the background). The total and the date range
 * stay live and cost the same whatever the trail size.
 */
const REFRESH_MS = 60_000;

interface CountsSnapshot {
	byTopic: Record<string, number>;
	byPublisher: Record<string, number>;
	computedAt: number;
}

export class StatsAggregator {
	private _snapshot: CountsSnapshot | null = null;
	private _refresh: Promise<CountsSnapshot> | null = null;

	constructor(private readonly _pool: Pool) {}

	async getStats(): Promise<AuditStats> {
		const [totalEvents, [[range]], counts] = await Promise.all([
			countAll(this._pool),
			// Two reads of the `received_at` index, whatever the size.
			this._pool.query<RowDataPacket[]>(
				`SELECT MIN(received_at) AS earliest, MAX(received_at) AS latest FROM ${EVENTS_TABLE}`
			),
			this._counts(),
		]);
		return {
			totalEvents,
			eventsByTopic: counts.byTopic as Record<Topic, number>,
			eventsByPublisher: counts.byPublisher as Record<ServiceId, number>,
			dateRange: { earliest: range.earliest, latest: range.latest },
		};
	}

	/** Starts the first pass at boot; a failure is logged, the first request retries. */
	warm(): void {
		this._startRefresh().catch((err) =>
			getLogger().warn("Audit stats warm-up failed", { error: String(err) })
		);
	}

	private _counts(): Promise<CountsSnapshot> {
		const snapshot = this._snapshot;
		if (!snapshot) {
			return this._startRefresh();
		}
		if (Date.now() - snapshot.computedAt >= REFRESH_MS && !this._refresh) {
			// A failed background refresh keeps the stale snapshot; the next call retries.
			this._startRefresh().catch((err) =>
				getLogger().warn("Audit stats refresh failed", { error: String(err) })
			);
		}
		return Promise.resolve(snapshot);
	}

	private _startRefresh(): Promise<CountsSnapshot> {
		this._refresh ??= Promise.all([
			countBy(this._pool, "topic"),
			countBy(this._pool, "publisher"),
		])
			.then(([byTopic, byPublisher]) => {
				this._snapshot = { byTopic, byPublisher, computedAt: Date.now() };
				return this._snapshot;
			})
			.finally(() => {
				this._refresh = null;
			});
		return this._refresh;
	}
}
