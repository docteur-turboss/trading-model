import { randomUUID } from "node:crypto";
import { normalizeError } from "@trading-model/contracts/errors";
import { getLogger } from "@trading-model/contracts/logger-registry";
import type { RiskEvent } from "@trading-model/contracts/risk-events";
import { MessageId } from "@trading-model/primitives/primitives";
import type { StatePort } from "../domain/ports";

export interface PendingRiskEvent {
	topic: RiskEvent;
	fields: Record<string, unknown>;
	/** Drawn when queued, so every send of the entry carries the same one. */
	messageId?: MessageId;
}

export interface RiskOutboxDeps {
	store: StatePort<PendingRiskEvent[]>;
	/** Posts one event on the bus; rejects when the bus refuses it. */
	send: (entry: PendingRiskEvent) => Promise<void>;
	setPending: (depth: number) => void;
	onDropped: () => void;
}

/** Bound of the waiting file: the oldest event is dropped (and logged) beyond it. */
const MAX_PENDING = 1000;

/**
 * Keeps each risk audit event on disk until the bus accepts it, in order.
 * Writes and sends each run one at a time, so a slow bus never delays a write.
 */
export class RiskOutbox {
	private _pending: PendingRiskEvent[] = [];
	private _chain: Promise<void> = Promise.resolve();
	private _writes: Promise<void> = Promise.resolve();

	constructor(private readonly _deps: RiskOutboxDeps) {}

	/**
	 * Loads the events kept by a previous run and replays them. Throws when the
	 * file cannot be read: starting on an empty queue would overwrite it.
	 */
	async init(): Promise<void> {
		// A file of the previous version has no messageId.
		this._pending = ((await this._deps.store.load()) ?? []).map((entry) => ({
			messageId: MessageId.of(randomUUID()),
			...entry,
		}));
		this._deps.setPending(this._pending.length);
		void this._save();
		await this.replay();
	}

	/** Replays the waiting events (startup, tick); never throws. */
	replay(): Promise<void> {
		this._chain = this._chain.then(() => this._drain()).catch(this._logFailure);
		return this._chain;
	}

	/** Resolves once the file holds every event published so far; does not wait for the bus. */
	flushed(): Promise<void> {
		return this._writes;
	}

	idle(): Promise<void> {
		return this._chain.then(() => this._writes);
	}

	/**
	 * Writes an event to the file, then posts it after the ones published before
	 * it; behind a waiting event it is left for the next `replay`.
	 * Never throws and does not make the caller wait for the bus.
	 */
	publish(entry: PendingRiskEvent): void {
		const idle = this._pending.length === 0;
		this._pending.push({ ...entry, messageId: MessageId.of(randomUUID()) });
		if (this._pending.length > MAX_PENDING) {
			this._deps.onDropped();
			getLogger().error("risk outbox full: oldest event dropped", {
				dropped: this._pending.shift(),
			});
		}
		this._deps.setPending(this._pending.length);
		void this._save();
		if (idle) {
			void this.replay();
		}
	}

	/**
	 * A failed write is logged and counted as a lost event (a crash now loses it);
	 * it does not hold the event back from the bus.
	 */
	private _save(): Promise<void> {
		this._writes = this._writes
			.then(() => this._deps.store.save(this._pending))
			.catch((error) => {
				this._logFailure(error);
				this._deps.onDropped();
			});
		return this._writes;
	}

	private _logFailure(error: unknown): void {
		getLogger().error("risk outbox failed", { error: normalizeError(error) });
	}

	private async _drain(): Promise<void> {
		let sent = false;
		while (this._pending[0]) {
			const head = this._pending[0];
			await this._writes;
			try {
				await this._deps.send(head);
			} catch (error) {
				getLogger().warn("risk outbox replay stopped", {
					topic: head.topic,
					pending: this._pending.length,
					error: normalizeError(error),
				});
				break;
			}
			// The bound may have dropped it during the send.
			if (this._pending[0] === head) {
				this._pending.shift();
			}
			sent = true;
			this._deps.setPending(this._pending.length);
		}
		if (sent) {
			await this._save();
		}
	}
}
