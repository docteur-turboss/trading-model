import type {
	CorrelationId,
	InstanceId,
	MessageId,
	ServiceId,
	Topic,
} from "@trading-model/primitives/primitives";
import type { Pool, RowDataPacket } from "mysql2/promise";
import type { ChainPoint } from "../../../domain/audit-chain";
import type {
	AuditChainReaderPort,
	ChainState,
	ChainStatePort,
} from "../../../domain/ports/audit-chain.port";
import type { AuditEventDocument } from "./filter-builder";

export const EVENTS_TABLE = "audit_events";
/** Events read per round trip: bounds memory on a five-year trail. */
const BATCH_SIZE = 1000;

export interface AuditEventRow extends RowDataPacket {
	chain_sequence: number;
	received_at: Date;
	expires_at: Date;
	data_hash: string;
	previous_hash: string;
	topic: string;
	event_type: string;
	publisher: string;
	instance_id: string;
	message_id: string;
	correlation_id: string | null;
	payload: string | null;
}

/** Column values of an event, in the INSERT order of `EVENT_COLUMNS`. */
export const EVENT_COLUMNS =
	"chain_sequence, received_at, expires_at, data_hash, previous_hash, topic, event_type, publisher, instance_id, message_id, correlation_id, payload";

/** `EVENT_COLUMNS` without `expires_at`, the only column the hash does not cover. */
const HASHED_COLUMNS = EVENT_COLUMNS.replace(" expires_at,", "");

export function rowOf(event: AuditEventDocument): unknown[] {
	const { metadata } = event;
	return [
		event.chainSequence,
		event.receivedAt,
		event.ttl,
		event.dataHash,
		event.previousHash,
		metadata.topic,
		metadata.eventType,
		metadata.publisher,
		metadata.instanceId,
		metadata.messageId,
		metadata.correlationId ?? null,
		event.payload === undefined ? null : JSON.stringify(event.payload),
	];
}

/**
 * The event as it was hashed: metadata keys in the builder's order, no
 * correlationId when absent, payload undefined when it had none.
 */
export function eventOf(row: AuditEventRow): AuditEventDocument {
	return {
		receivedAt: row.received_at,
		ttl: row.expires_at,
		dataHash: row.data_hash,
		previousHash: row.previous_hash,
		chainSequence: row.chain_sequence,
		metadata: {
			topic: row.topic as Topic,
			eventType: row.event_type,
			publisher: row.publisher as ServiceId,
			instanceId: row.instance_id as InstanceId,
			messageId: row.message_id as MessageId,
			...(row.correlation_id === null
				? {}
				: { correlationId: row.correlation_id as CorrelationId }),
		},
		payload: row.payload === null ? undefined : JSON.parse(row.payload),
	};
}

export class MySqlAuditChainReader implements AuditChainReaderPort {
	constructor(private readonly _pool: Pool) {}

	async *eventsAfter(
		afterSequence: number | null
	): AsyncIterable<AuditEventDocument> {
		let after = afterSequence ?? 0;
		while (true) {
			const [rows] = await this._pool.query<AuditEventRow[]>(
				`SELECT ${HASHED_COLUMNS} FROM ${EVENTS_TABLE} WHERE chain_sequence > ? ORDER BY chain_sequence LIMIT ?`,
				[after, BATCH_SIZE]
			);
			for (const row of rows) {
				yield eventOf(row);
			}
			if (rows.length < BATCH_SIZE) {
				return;
			}
			after = rows[rows.length - 1].chain_sequence;
		}
	}

	head(): Promise<ChainPoint | null> {
		return headOf(this._pool);
	}
}

/** The newest event of the trail, read through `db` (a pool or a held connection). */
export async function headOf(
	db: Pick<Pool, "query">
): Promise<ChainPoint | null> {
	const [[last]] = await db.query<RowDataPacket[]>(
		`SELECT chain_sequence, data_hash FROM ${EVENTS_TABLE} ORDER BY chain_sequence DESC LIMIT 1`
	);
	return last
		? { chainSequence: Number(last.chain_sequence), dataHash: last.data_hash }
		: null;
}

/** One row (id 1) holds how far the chain was verified and anchored. */
export class MySqlChainState implements ChainStatePort {
	constructor(private readonly _pool: Pool) {}

	async load(): Promise<ChainState> {
		const [[row]] = await this._pool.query<RowDataPacket[]>(
			"SELECT verified_sequence, verified_hash, anchored_sequence, anchored_hash FROM audit_chain_state WHERE id = 1"
		);
		const point = (sequence: number | null, hash: string | null) =>
			sequence === null || hash === null
				? null
				: { chainSequence: sequence, dataHash: hash };
		return {
			verified: row ? point(row.verified_sequence, row.verified_hash) : null,
			anchored: row ? point(row.anchored_sequence, row.anchored_hash) : null,
		};
	}

	async save({ verified, anchored }: ChainState): Promise<void> {
		const values = [
			verified?.chainSequence ?? null,
			verified?.dataHash ?? null,
			anchored?.chainSequence ?? null,
			anchored?.dataHash ?? null,
		];
		await this._pool.query(
			`INSERT INTO audit_chain_state (id, verified_sequence, verified_hash, anchored_sequence, anchored_hash)
			 VALUES (1, ?, ?, ?, ?) AS new
			 ON DUPLICATE KEY UPDATE verified_sequence = new.verified_sequence, verified_hash = new.verified_hash,
			   anchored_sequence = new.anchored_sequence, anchored_hash = new.anchored_hash`,
			values
		);
	}
}
