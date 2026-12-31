import type { Signal } from "@trading-model/contracts/wire/signals";
import type { Pool, RowDataPacket } from "mysql2";
import type { SignalStorePort } from "../../../domain/ports/signal-store.port";

interface SignalRow extends RowDataPacket {
	id: string;
	schema_version: number;
	source_id: string;
	dimension: Signal["dimension"];
	asset_id: string | null;
	sector: string | null;
	area: string | null;
	observed_at: Date;
	ingested_at: Date;
	confidence_score: number;
	/** JSON column: mysql2 returns it parsed. */
	payload: Signal["payload"];
}

/** Rows per statement: keeps one upsert under `max_allowed_packet`, and one read page small. */
export const SIGNAL_BATCH_SIZE = 1000;

const COLUMNS =
	"id, schema_version, source_id, dimension, asset_id, sector, area, observed_at, ingested_at, confidence_score, payload";

/** A signal already stored keeps its row: a replayed collection changes nothing. */
const INSERT_SQL = `INSERT INTO signals (${COLUMNS}) VALUES ? ON DUPLICATE KEY UPDATE id = id`;

/** A restated observation (split-adjusted price) replaces the stored value. Not point-in-time: reads filter on `observed_at`, so a past date returns the latest scale (ADR-0093). */
const RESTATE_SQL = `INSERT INTO signals (${COLUMNS}) VALUES ? AS new ON DUPLICATE KEY UPDATE payload = new.payload, ingested_at = new.ingested_at, confidence_score = new.confidence_score`;

/**
 * One branch per subject, so each reads its own `(subject, observed_at)` index, not the other subjects' rows.
 * `chk_signals_one_subject` keeps the branches disjoint: `UNION ALL` cannot duplicate.
 */
const forSubject = (subject: string) =>
	`(SELECT ${COLUMNS} FROM signals
	WHERE ${subject}
		AND dimension IN (?)
		AND (? IS NULL OR source_id = ?)
		AND (? IS NULL OR JSON_UNQUOTE(JSON_EXTRACT(payload, '$.metric')) = ?)
		AND observed_at >= ? AND (observed_at > ? OR id > ?) AND observed_at < ?
	ORDER BY observed_at, id
	LIMIT ?)`;

const SELECT_FOR_ASSET_SQL = `${forSubject("asset_id = ?")}
	UNION ALL ${forSubject("sector = ?")}
	UNION ALL ${forSubject("area IN (?)")}
	ORDER BY observed_at, id
	LIMIT ?`;

interface NewestRow extends RowDataPacket {
	source_id: string;
	ingested: Date;
}

interface ObservedRow extends RowDataPacket {
	observed: Date | null;
}

// The freshness reads run at collector start, with no HTTP caller: they keep 30 s over the pool's 10 s.
/** Loose index scan of `idx_signals_source_ingested` (migration 015): one lookup per source. */
const NEWEST_INGESTED_SQL =
	"SELECT /*+ MAX_EXECUTION_TIME(30000) */ source_id, MAX(ingested_at) AS ingested FROM signals GROUP BY source_id";

// 31 days (one monthly cycle) before the source's newest ingestion, not before now: a stopped source keeps its value. A restated or backfilled source may still hold all its history there.
const NEWEST_OBSERVED_SQL = `SELECT /*+ MAX_EXECUTION_TIME(30000) */ MAX(observed_at) AS observed FROM signals
	WHERE source_id = ? AND ingested_at >= ? - INTERVAL 31 DAY AND observed_at <> ingested_at`;

/** Rows were written from checked signals: the payload matches its dimension. */
function _toSignal(row: SignalRow): Signal {
	return {
		id: row.id,
		schemaVersion: row.schema_version,
		sourceId: row.source_id,
		dimension: row.dimension,
		assetId: row.asset_id,
		sector: row.sector,
		area: row.area,
		observedAt: row.observed_at.toISOString(),
		ingestedAt: row.ingested_at.toISOString(),
		confidenceScore: row.confidence_score,
		payload: row.payload,
	} as Signal;
}

/** Signals on the MySQL `signals` table (migrations 006, 009). */
export const createMySqlSignalStore = (db: Pool): SignalStorePort => ({
	async save(signals, restate = false) {
		if (signals.length === 0) {
			return;
		}
		const rows = signals.map((signal) => [
			signal.id,
			signal.schemaVersion,
			signal.sourceId,
			signal.dimension,
			signal.assetId,
			signal.sector,
			signal.area,
			new Date(signal.observedAt),
			new Date(signal.ingestedAt),
			signal.confidenceScore,
			JSON.stringify(signal.payload),
		]);
		for (let i = 0; i < rows.length; i += SIGNAL_BATCH_SIZE) {
			await db
				.promise()
				.query(restate ? RESTATE_SQL : INSERT_SQL, [
					rows.slice(i, i + SIGNAL_BATCH_SIZE),
				]);
		}
	},

	async newestBySource() {
		const [rows] = await db.promise().query<NewestRow[]>(NEWEST_INGESTED_SQL);
		const newestBySource: Awaited<
			ReturnType<SignalStorePort["newestBySource"]>
		> = new Map();
		// One statement per source (a constant bound makes it an index range), one at a time to leave the pool free.
		for (const { source_id, ingested } of rows) {
			const [[newest]] = await db
				.promise()
				.query<ObservedRow[]>(NEWEST_OBSERVED_SQL, [source_id, ingested]);
			newestBySource.set(source_id, {
				ingestedAt: ingested.getTime(),
				observedAt: newest.observed?.getTime() ?? null,
			});
		}
		return newestBySource;
	},

	async findForAsset({
		assetId,
		sector,
		areas,
		dimensions,
		sourceId = null,
		metric = null,
		from,
		afterId = "",
		to,
		limit,
	}) {
		// `IN ()` is a syntax error: no applicable dimension means no signal.
		if (dimensions.length === 0) {
			return [];
		}
		const filters = [
			dimensions,
			sourceId,
			sourceId,
			metric,
			metric,
			new Date(from),
			new Date(from),
			afterId,
			new Date(to),
			limit,
		];
		const [rows] = await db.promise().query<SignalRow[]>(
			SELECT_FOR_ASSET_SQL,
			// `IN ()` is a syntax error: an asset without areas matches none.
			[
				assetId,
				...filters,
				sector,
				...filters,
				areas.length > 0 ? areas : [null],
				...filters,
				limit,
			]
		);
		return rows.map(_toSignal);
	},
});
