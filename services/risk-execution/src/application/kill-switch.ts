import {
	isStale,
	type KillTarget,
	limitBreaches,
	yearLoss,
} from "../domain/accounting";
import { engages } from "../domain/kill-switch";
import { HARD_CEILINGS } from "../domain/limits";
import { equity } from "../domain/state";
import type { ExecutionContext } from "./execution-context";

/** A business refusal of `rearm` (answered 403), as opposed to a failure (5xx). */
export class RearmRefusedError extends Error {}

/**
 * Engagement, re-arm and automatic triggers of the kill switch. Every method
 * but `engage` and `rearm` is called from inside the queue.
 */
export class KillSwitch {
	constructor(
		private readonly _ctx: ExecutionContext,
		/** Cancels the open orders of a symbol, or all of them (`null`). */
		private readonly _cancelOpen: (symbol: string | null) => Promise<void>,
		/** Sells the positions of a symbol, or all of them (`null`), by limit orders in the price band. */
		private readonly _exit: (symbol: string | null) => Promise<void>
	) {}

	engage(scope: KillTarget, reason: string, actor: string): Promise<void> {
		const target = scope.scope === "global" ? null : scope.symbol;
		// The flag is set now, whatever the queue holds; cancels and persistence follow in it.
		const flagged =
			this._ctx.state !== undefined && this._flag(target, reason, actor);
		return this._ctx.run(async () => {
			// A rearm queued before this engage may have cleared the flag set above.
			if (this._flag(target, reason, actor) || flagged) {
				await this._cancelOpen(target);
			} else {
				// Already engaged: the operator's action is still audited.
				this._emitEngaged(target, reason, actor);
			}
			await this._ctx.save();
		});
	}

	rearm(target: KillTarget, reason: string, actor: string): Promise<void> {
		const symbol = target.scope === "symbol" ? target.symbol : undefined;
		return this._ctx.run(async () => {
			const refuse = (refusal: string): never => {
				this._ctx.emit("kill_switch.rearm_refused", {
					scope: target.scope,
					symbol,
					reason,
					actor,
					refusal,
				});
				throw new RearmRefusedError(refusal);
			};
			if (this._ctx.broken) {
				refuse(
					"Kill switch state is unreadable or unwritable: fix the state file or its volume, then restart"
				);
			}
			const { state } = this._ctx;
			const ks = state.killSwitch;
			const current = symbol === undefined ? ks.global : ks.symbols[symbol];
			if (!current) {
				return; // nothing engaged: no state change, no `rearmed` audit event
			}
			const refusal = this._rearmRefusal(symbol === undefined, current, actor);
			if (refusal) {
				refuse(refusal);
			}
			// Without this the drawdown (hwm - equity) is still over the limit and the switch re-engages at the next tick.
			const previousHwm = state.hwm;
			if (current === "drawdown") {
				state.hwm = equity(state);
			}
			if (symbol === undefined) {
				ks.global = null;
			} else {
				delete ks.symbols[symbol];
			}
			try {
				await this._ctx.save();
			} catch (error) {
				// Not durable: stay engaged in memory, as after a restart, and emit nothing.
				state.hwm = previousHwm;
				if (symbol === undefined) {
					ks.global = current ?? null;
				} else if (current) {
					ks.symbols[symbol] = current;
				}
				throw error;
			}
			this._ctx.emit("kill_switch.rearmed", {
				scope: target.scope,
				symbol,
				reason,
				actor,
				...(current === "drawdown" && {
					previousHwm,
					hwm: state.hwm,
				}),
			});
		});
	}

	private _rearmRefusal(
		isGlobal: boolean,
		current: string,
		actor: string
	): string | undefined {
		const { state, deps } = this._ctx;
		const { allocatedCapital, cumulativeLossPct } = deps.limits;
		if (
			isGlobal &&
			equity(state) < (1 - cumulativeLossPct) * allocatedCapital
		) {
			return "Equity is under the cumulative loss floor: no re-arm until equity is back over it, after an owner review of the stop and a change of the allocated capital";
		}
		if (
			isGlobal &&
			yearLoss(state) >= HARD_CEILINGS.cumulativeLossPct * allocatedCapital
		) {
			return "The losses of the last 365 days reach the loss budget: no re-arm until they fall under it";
		}
		if (current === "drawdown" && actor !== deps.ownerActor) {
			return "Only the owner re-arms after the drawdown stop";
		}
		return undefined;
	}

	/**
	 * An audit event was dropped (policy §4.3): engages the global switch, saved
	 * before its own event is published. No-op once on, so that event dropping
	 * another one cannot loop. Dropped before `start` loads the state: engaged by
	 * the queue, behind the load.
	 */
	auditLost(): Promise<void> {
		const early = this._ctx.state?.killSwitch;
		if (early?.global) {
			return Promise.resolve();
		}
		const reason = "audit_outbox_overflow";
		if (early) {
			early.global = reason;
		}
		return this._ctx.run(async () => {
			const ks = this._ctx.state.killSwitch;
			if (!early && ks.global) {
				return;
			}
			// A rearm queued before may have cleared the flag set above.
			ks.global ??= reason;
			try {
				await this._ctx.save();
			} finally {
				// A failed write still cancels: the switch stays on in memory.
				this._emitEngaged(null, reason, "system");
				await this._cancelOpen(null);
			}
			await this._ctx.save();
		});
	}

	/** Automatic engagement: cancels the open orders when the switch was off. */
	async trigger(
		symbol: string | null,
		reason: string,
		actor = "system"
	): Promise<void> {
		if (this._flag(symbol, reason, actor)) {
			await this._cancelOpen(symbol);
			if (reason === "drawdown" || reason === "cumulative_loss") {
				await this._exit(symbol);
			}
		}
	}

	/** Sets the switch in memory; false when it was already on. */
	private _flag(symbol: string | null, reason: string, actor: string): boolean {
		const ks = this._ctx.state.killSwitch;
		const current = symbol === null ? ks.global : ks.symbols[symbol];
		if (!engages(current, reason)) {
			return false;
		}
		if (symbol === null) {
			ks.global = reason;
		} else {
			ks.symbols[symbol] = reason;
		}
		this._emitEngaged(symbol, reason, actor);
		return true;
	}

	private _emitEngaged(
		symbol: string | null,
		reason: string,
		actor: string
	): void {
		this._ctx.emit("kill_switch.engaged", {
			scope: symbol === null ? "global" : "symbol",
			symbol,
			reason,
			actor,
		});
	}

	async checkLimits(): Promise<void> {
		for (const { symbol, reason } of limitBreaches(
			this._ctx.state,
			this._ctx.deps.limits
		)) {
			await this.trigger(symbol, reason);
		}
		// Every tick, so that an exit cut short by a failure or a restart resumes.
		const { global } = this._ctx.state.killSwitch;
		if (global === "drawdown" || global === "cumulative_loss") {
			await this._exit(null);
		}
	}

	async checkStale(now: number): Promise<void> {
		const { state, deps } = this._ctx;
		const priced = this._ctx.pricedSymbols();
		const stale = priced.filter((sym) =>
			isStale(state.marks[sym], now, deps.limits.haltAgeMs)
		);
		for (const sym of stale) {
			await this.trigger(sym, "stale_data");
		}
		if (stale.length && stale.length === priced.length) {
			await this.trigger(null, "stale_data");
		}
	}

	/** Counts a broker rejection or error towards the reject storm trigger. */
	async failure(symbol: string): Promise<void> {
		const { limits } = this._ctx.deps;
		const now = this._ctx.now();
		const failures = (this._ctx.state.failures ?? [])
			.filter((failure) => now - failure.at < limits.rejectWindowMs)
			.concat({ at: now, symbol });
		this._ctx.state.failures = failures;
		if (
			failures.filter((failure) => failure.symbol === symbol).length >=
			limits.rejectsPerSymbol
		) {
			await this.trigger(symbol, "rejects");
		}
		if (failures.length >= limits.rejectsGlobal) {
			await this.trigger(null, "rejects");
		}
	}
}
