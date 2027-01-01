import type { Order } from "@trading-model/contracts/order-intent";
import { withTimeout } from "@trading-model/contracts/retry";
import { DurationMs } from "@trading-model/primitives/primitives";
import { type DailyRow, dailyRow } from "../domain/accounting";
import { transition } from "../domain/order";
import type { MarketPrice } from "../domain/ports";
import { pruneFinalOrders, type RiskState } from "../domain/state";
import type { RiskExecutionDeps } from "./risk-execution";

/** A mark rising more than `priceBandPct` times this from the previous one needs a second read. */
const MARK_JUMP_FACTOR = 10;

/** The state and the single serial queue shared by the use cases of `RiskExecution`. */
export class ExecutionContext {
	state!: RiskState;
	ready = false;
	broken = false;
	/** Set by a state write past its deadline; every later `save` throws it until that write settles. */
	private _stalled?: unknown;
	/** True when the last reconciliation found differences (not when the broker was unreachable). */
	mismatch = false;
	/** Ledger start and fees of the last broker account read; null before the first one. */
	ledger: { startedAt: number; fees: number } | null = null;
	lastReconcile = 0;
	private _tail: Promise<unknown> = Promise.resolve();
	/** Transitions not yet persisted: the audit trail only records saved facts. */
	private readonly _unsaved: Record<string, unknown>[] = [];
	/** Last price refused by the jump guard, per symbol. */
	private readonly _held: Record<string, MarketPrice> = {};
	/** Daily statement; never written while `dailyUnreadable`, so an unreadable file is not replaced. */
	daily: Record<string, DailyRow> = {};
	dailyUnreadable = false;
	readonly now: () => number;

	constructor(readonly deps: RiskExecutionDeps) {
		this.now = deps.now ?? Date.now;
	}

	/** Runs one operation at a time: a single replica owns the state. */
	run<Result>(fn: () => Promise<Result>): Promise<Result> {
		const result = this._tail.then(fn);
		// biome-ignore lint/plugin: the error reaches the caller through `result`; the chain only keeps going
		this._tail = result.catch(() => undefined);
		return result;
	}

	/** Every call out of the service has a deadline: none holds the queue without bound. */
	bounded<Result>(call: Promise<Result>, what: string): Promise<Result> {
		const ms = this.deps.limits.submitTimeoutMs;
		return withTimeout(
			call,
			DurationMs.of(ms),
			`${what} timeout after ${ms} ms`
		);
	}

	/**
	 * Applies an order transition; it is emitted by the next successful `save`,
	 * so a `kill_switch.engaged` it causes may be published before it.
	 */
	move(order: Order, to: Order["status"]): void {
		transition(order, to);
		const { day } = this.state;
		if (to === "filled") {
			day.filled = (day.filled ?? 0) + 1;
		} else if (to === "rejected" || to === "broker_rejected") {
			day.rejected = (day.rejected ?? 0) + 1;
		}
		this._unsaved.push({
			clientOrderId: order.clientOrderId,
			symbol: order.symbol,
			status: to,
			reason: order.reason,
			modelVersion: order.modelVersion,
			actor: order.actor,
		});
	}

	/** Drops an order and its unsaved transitions: its first save failed, so it was never recorded. */
	forget(order: Order): void {
		delete this.state.orders[order.clientOrderId];
		const kept = this._unsaved.filter(
			(fields) => fields.clientOrderId !== order.clientOrderId
		);
		this._unsaved.splice(0, this._unsaved.length, ...kept);
	}

	emit(event: string, fields: Record<string, unknown>): void {
		this.deps.emit?.(event, { ...fields, mode: this.deps.mode });
	}

	/**
	 * Prunes and persists the state (not when it was unreadable), then emits the
	 * transitions. Called inside `run`.
	 * A write past its deadline is not cancelled and may still land: the service
	 * is broken and writes nothing until it settles, so it cannot replace a newer state.
	 */
	async save(): Promise<void> {
		if (this._stalled) {
			throw this._stalled;
		}
		if (!this.broken) {
			// Final orders older than the longest window read by the pre-trade checks (rate: 60 s, duplicates).
			const keepMs = Math.max(60_000, this.deps.limits.duplicateWindowMs);
			pruneFinalOrders(this.state, this.now(), keepMs);
			let settled = false;
			const write = this.deps.store.save(this.state).finally(() => {
				settled = true;
			});
			try {
				await this.bounded(write, "state write");
			} catch (error) {
				if (!settled) {
					this.broken = true;
					this._stalled = error;
					const resume = () => {
						this.broken = false;
						this._stalled = undefined;
					};
					write.then(resume, (late) => {
						this.emit("state.write_error", { error: String(late) });
						resume();
					});
				}
				throw error;
			}
		}
		for (const fields of this._unsaved.splice(0)) {
			this.emit("order.transition", fields);
		}
		if (this.deps.flushed) {
			try {
				await this.bounded(this.deps.flushed(), "audit outbox write");
			} catch (error) {
				// The state is saved: a stuck outbox must not freeze the queue; its events may be lost.
				this.emit("audit.flush_error", { error: String(error) });
			}
		}
	}

	/** Loads the daily statement; an unreadable one is reported and left alone, trading goes on. */
	async loadDaily(): Promise<void> {
		try {
			const loaded = await this.deps.daily?.load();
			if (
				loaded !== undefined &&
				(typeof loaded !== "object" || Array.isArray(loaded))
			) {
				throw new Error("daily statement has an invalid shape");
			}
			this.daily = loaded ?? {};
		} catch (error) {
			this.dailyUnreadable = true;
			this.emit("daily.unreadable", { error: String(error) });
		}
	}

	/** Upserts the row of the accounting day (`state.day.date`, one per UTC day, so a restart keeps one); a failure is reported, never thrown. Called inside `run`. */
	async recordDaily(): Promise<void> {
		const { daily } = this.deps;
		if (!daily || this.dailyUnreadable || this.broken) {
			return;
		}
		// The accounting day, not the clock: `rollDay` defers the roll while a held mark is stale.
		const { date } = this.state.day;
		try {
			this.daily[date] = dailyRow(this.state, this.daily[date]);
			await this.bounded(daily.save(this.daily), "daily statement write");
		} catch (error) {
			this.emit("daily.write_error", { error: String(error) });
		}
	}

	/** Allowed instruments that ever had a price: a symbol never read is not stale data. */
	pricedSymbols(): string[] {
		return Object.keys(this.deps.limits.instruments).filter(
			(sym) => this.state.marks[sym]
		);
	}

	/** The prices of the symbols, state untouched; none when the read failed. */
	async fetchPrices(
		symbols: string[],
		barMs?: number
	): Promise<Record<string, MarketPrice>> {
		try {
			return await this.bounded(
				this.deps.prices.latest(symbols, barMs),
				"price read"
			);
		} catch (error) {
			this.emit("prices.error", { error: String(error) });
			return {};
		}
	}

	/** Whether the jump guard of `markPrices` is holding this very read. Called inside `run`. */
	isHeld(symbol: string, read: MarketPrice | undefined): boolean {
		return read !== undefined && this._held[symbol] === read;
	}

	/**
	 * Marks the symbols at the prices read (never older than the mark; aged by `barMs` when given).
	 * A price beyond `priceBandPct × MARK_JUMP_FACTOR` of the mark waits for a later read within that
	 * distance of it. Called inside `run`.
	 */
	markPrices(read: Record<string, MarketPrice>, barMs?: number): void {
		const reach = this.deps.limits.priceBandPct * MARK_JUMP_FACTOR;
		for (const [symbol, mark] of Object.entries(read)) {
			const previous = this.state.marks[symbol];
			if (mark.at < (previous?.at ?? 0)) {
				continue;
			}
			if (previous && Math.abs(mark.price / previous.price - 1) > reach) {
				const held = this._held[symbol];
				this._held[symbol] = mark;
				if (
					!held ||
					held.at >= mark.at ||
					Math.abs(mark.price / held.price - 1) > reach
				) {
					continue;
				}
			}
			delete this._held[symbol];
			this.state.marks[symbol] = barMs
				? {
						...mark,
						maxAgeMs: Math.max(2 * barMs, this.deps.limits.haltAgeMs),
					}
				: mark;
		}
	}
}
