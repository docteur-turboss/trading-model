import {
	ErrorCode,
	errorProp,
	makeErrorCode,
} from "@trading-model/contracts/errors";
import { HTTP_STATUS } from "@trading-model/contracts/http-status";
import { unavailableError } from "@trading-model/messaging-client/shared/errors";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { EVENTS_STORED_TOTAL } from "../../../config/metrics";
import { computeAuditHash, hashedContentOf } from "../../../domain/audit-chain";
import {
	EVENT_COLUMNS,
	EVENTS_TABLE,
	headOf,
	rowOf,
} from "./audit-chain-reader";
import {
	type AuditPage,
	AuditQuerier,
	type StoredAuditEvent,
} from "./audit-querier";
import type { AuditEventDocument, AuditEventQuery } from "./filter-builder";

export type { AuditEventDocument, AuditEventQuery };

/** Driver codes of a database that cannot be reached: the event stays in the journal until it is back. */
const DB_DOWN_CODES: ReadonlySet<string> = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ETIMEDOUT",
	"EPIPE",
	"ENOTFOUND",
	"EAI_AGAIN",
	"PROTOCOL_CONNECTION_LOST",
]);

const agentError = makeErrorCode(
	ErrorCode.Agent,
	HTTP_STATUS.SERVICE_UNAVAILABLE
);

/** Named lock of the chain head (ADR-0050): one writer at a time, across replicas. */
const HEAD_LOCK = "audit_chain_head";
/** Seconds a batch waits for the lock before its events fail (503, the bus retries). */
const LOCK_WAIT_S = 30;

/** Events chained in one multi-row INSERT. */
const MAX_BATCH = 100;
/** Queue cap: 10 batches bound memory when MySQL is slow; beyond it, 503 and the bus retries. */
const MAX_PENDING = 10 * MAX_BATCH;

interface PendingWrite {
	event: AuditEventDocument;
	resolve: () => void;
	reject: (err: unknown) => void;
}

export class AuditRepository {
	private readonly _querier: AuditQuerier;
	/** Events of this instance waiting for the next batch. */
	private _pending: PendingWrite[] = [];
	private _draining = false;
	/** Writes left to do one by one after a failed batch. */
	private _solo = 0;

	constructor(private readonly _pool: Pool) {
		this._querier = new AuditQuerier(_pool);
	}

	/**
	 * Appends the event to the hash chain. Messages arrive concurrently and are
	 * queued; each batch is chained under the named lock of the head, so
	 * replicas never take the same sequence. A message already recorded
	 * (redelivery, same messageId) is not recorded twice.
	 */
	insert(event: AuditEventDocument): Promise<void> {
		if (this._pending.length >= MAX_PENDING) {
			return Promise.reject(agentError("Audit write queue is full"));
		}
		return new Promise<void>((resolve, reject) => {
			this._pending.push({ event, resolve, reject });
			if (!this._draining) {
				this._draining = true;
				void this._drain();
			}
		});
	}

	private async _drain(): Promise<void> {
		while (this._pending.length > 0) {
			const batch: PendingWrite[] = [];
			try {
				await this._writeBatch(batch);
			} catch (cause) {
				if (batch.length > 1) {
					// One bad row must not fail the others: retry them one by one.
					this._solo = batch.length;
					this._pending.unshift(...batch);
					continue;
				}
				const code = errorProp(cause, "code");
				const err = (
					typeof code === "string" && DB_DOWN_CODES.has(code)
						? unavailableError
						: agentError
				)("Failed to persist audit event", { cause });
				// Failed before taking its batch: the oldest events fail, the bus retries them.
				const failed =
					batch.length > 0 ? batch : this._pending.splice(0, MAX_BATCH);
				for (const item of failed) {
					item.reject(err);
				}
			}
		}
		this._draining = false;
	}

	/** Fills `batch` once the lock is held: writes queued meanwhile join it. */
	private async _writeBatch(batch: PendingWrite[]): Promise<void> {
		const connection = await this._pool.getConnection();
		try {
			const [[lock]] = await connection.query<RowDataPacket[]>(
				"SELECT GET_LOCK(?, ?) AS held",
				[HEAD_LOCK, LOCK_WAIT_S]
			);
			if (lock.held !== 1) {
				throw new Error("Audit chain lock not acquired in time");
			}
			try {
				const size = this._solo > 0 ? 1 : MAX_BATCH;
				this._solo = Math.max(0, this._solo - 1);
				batch.push(...this._pending.splice(0, size));
				await this._chain(connection, batch);
			} finally {
				await connection.query("DO RELEASE_LOCK(?)", [HEAD_LOCK]);
			}
		} finally {
			connection.release();
		}
	}

	/** Under the lock: skips recorded messages, chains the rest after the head. */
	private async _chain(
		connection: PoolConnection,
		batch: PendingWrite[]
	): Promise<void> {
		const ids = batch.map((item) => item.event.metadata.messageId);
		const [found] = await connection.query<RowDataPacket[]>(
			`SELECT message_id FROM ${EVENTS_TABLE} WHERE message_id IN (?)`,
			[ids]
		);
		const seen = new Set(found.map((row) => row.message_id as string));
		let tail = (await headOf(connection)) ?? { dataHash: "", chainSequence: 0 };
		const fresh: PendingWrite[] = [];
		const duplicates: PendingWrite[] = [];
		for (const item of batch) {
			const { event } = item;
			if (seen.has(event.metadata.messageId)) {
				duplicates.push(item);
				continue;
			}
			seen.add(event.metadata.messageId);
			event.previousHash = tail.dataHash;
			event.chainSequence = tail.chainSequence + 1;
			event.dataHash = computeAuditHash(hashedContentOf(event));
			tail = { dataHash: event.dataHash, chainSequence: event.chainSequence };
			fresh.push(item);
		}
		if (fresh.length > 0) {
			await connection.query(
				`INSERT INTO ${EVENTS_TABLE} (${EVENT_COLUMNS}) VALUES ?`,
				[fresh.map((item) => rowOf(item.event))]
			);
		}
		for (const item of fresh) {
			EVENTS_STORED_TOTAL.inc({ status: "success" });
			item.resolve();
		}
		for (const item of duplicates) {
			EVENTS_STORED_TOTAL.inc({ status: "duplicate" });
			item.resolve();
		}
	}

	findById(messageId: string): Promise<StoredAuditEvent | null> {
		return this._querier.findById(messageId);
	}

	query(query: AuditEventQuery): Promise<AuditPage> {
		return this._querier.query(query);
	}
}
