import { randomUUID } from "node:crypto";
import {
	marketableLimit,
	type Order,
	POSITION_EPSILON,
} from "@trading-model/contracts/order-intent";
import { applyFill, isStale, reconciliationDiffs } from "../domain/accounting";
import { FINAL } from "../domain/order";
import type { BrokerAccount, BrokerOrderView } from "../domain/ports";
import { isOpen } from "../domain/state";
import type { ExecutionContext } from "./execution-context";
import type { KillSwitch } from "./kill-switch";

function targetStatus(order: Order, view: BrokerOrderView): Order["status"] {
	switch (view.status) {
		case "filled":
			return "filled";
		case "rejected":
			return "broker_rejected";
		case "cancelled":
			return "cancelled";
		default:
			if (view.filledQty > 0) {
				return "partially_filled";
			}
			// still open at the broker: no way back to acknowledged (ADR-0064 §3)
			return order.status === "cancel_requested"
				? order.status
				: "acknowledged";
	}
}

/**
 * Broker submission, order follow-up, cancellation and reconciliation. Every
 * method but `cancel` is called from inside the queue.
 */
export class OrderTracking {
	constructor(
		private readonly _ctx: ExecutionContext,
		private readonly _kill: KillSwitch
	) {}

	cancel(clientOrderId: string): Promise<Order["status"] | "not_found"> {
		return this._ctx.run(async () => {
			const { orders } = this._ctx.state;
			const order = Object.hasOwn(orders, clientOrderId)
				? orders[clientOrderId]
				: undefined;
			if (!order) {
				return "not_found";
			}
			if (isOpen(order)) {
				await this._cancelAtBroker(order);
			}
			await this._ctx.save();
			return order.status;
		});
	}

	async submit(order: Order): Promise<void> {
		this._ctx.move(order, "submitted");
		try {
			await this._ctx.save();
		} catch (error) {
			// Never sent: a retry of the decision is a new order, not a duplicate.
			this._ctx.forget(order);
			throw error;
		}
		try {
			const view = await this._ctx.bounded(
				this._ctx.deps.broker.submit({
					clientOrderId: order.clientOrderId,
					symbol: order.symbol,
					side: order.side,
					quantity: order.quantity,
					limitPrice: order.limitPrice,
					referencePrice: order.referencePrice,
				}),
				"broker"
			);
			await this._apply(order, view);
		} catch (error) {
			// Never resent: the broker is asked by client order id (ADR-0064 §3).
			this._emitBrokerError(order, error);
			this._ctx.move(order, "unknown");
			await this._kill.failure(order.symbol);
			await this.resolve(order);
			await this.reconcile();
		}
		await this._ctx.save();
	}

	async resolve(order: Order): Promise<void> {
		const wasSubmitted = order.status === "submitted";
		try {
			const view = await this._ctx.bounded(
				this._ctx.deps.broker.query(order.clientOrderId),
				"broker"
			);
			if (view) {
				return await this._apply(order, view);
			}
			if (order.status === "submitted") {
				this._ctx.move(order, "unknown");
			}
			// The paper ledger is the whole broker: absent there, never received (ADR-0064 §3).
			if (
				this._ctx.deps.mode === "paper" &&
				(order.status === "unknown" || order.status === "cancel_requested")
			) {
				this._ctx.move(order, "expired");
			}
		} catch (error) {
			this._emitBrokerError(order, error);
			if (order.status === "submitted") {
				this._ctx.move(order, "unknown");
			}
		}
		if (order.status === "unknown" && wasSubmitted) {
			await this.reconcile();
		}
	}

	async expire(order: Order): Promise<void> {
		if (order.status === "accepted") {
			return this._ctx.move(order, "expired");
		}
		await this._brokerCancel(
			order,
			(view) => view.filledQty > order.filledQty || view.status === "cancelled"
		);
		if (!FINAL.has(order.status)) {
			this._ctx.move(order, "expired");
		}
	}

	async cancelOpen(symbol: string | null): Promise<void> {
		for (const order of Object.values(this._ctx.state.orders).filter(
			(candidate) =>
				isOpen(candidate) && (symbol === null || candidate.symbol === symbol)
		)) {
			await this._cancelAtBroker(order);
		}
	}

	/** Policy §4.1: closes the positions, sells and short covers (net of the open closing orders) at the far end of the price band; one failure does not stop the others. */
	async exitPositions(symbol: string | null): Promise<void> {
		const { state, deps } = this._ctx;
		for (const sym of Object.keys(state.positions)) {
			// Read at each turn: a nested kill-switch exit may already have closed it.
			const held = state.positions[sym];
			const mark = state.marks[sym];
			const side = held < 0 ? "buy" : "sell";
			const closing = Object.values(state.orders)
				.filter(
					(open) => isOpen(open) && open.symbol === sym && open.side === side
				)
				.reduce((total, open) => total + open.quantity - open.filledQty, 0);
			const quantity = Math.abs(held) - closing;
			if (
				quantity <= POSITION_EPSILON ||
				!mark?.price ||
				(symbol !== null && sym !== symbol)
			) {
				continue;
			}
			const { price } = mark;
			// Never priced on a stale mark: the stop retries at each tick until a fresh one (issue #4711).
			if (isStale(mark, this._ctx.now(), deps.limits.haltAgeMs)) {
				this._ctx.emit("exit.deferred", { symbol: sym, markAt: mark.at });
				continue;
			}
			const clientOrderId = `exit-${randomUUID()}`;
			const order: Order = {
				clientOrderId,
				decisionId: clientOrderId,
				symbol: sym,
				side,
				quantity,
				limitPrice: marketableLimit(side, price, deps.limits),
				referencePrice: price,
				status: "received",
				filledQty: 0,
				quoteQty: 0,
				fee: 0,
				createdAt: this._ctx.now(),
				mode: deps.mode,
				modelVersion: "kill-switch",
				actor: "system",
			};
			state.orders[clientOrderId] = order;
			this._ctx.move(order, "accepted");
			try {
				await this.submit(order);
			} catch (error) {
				this._emitBrokerError(order, error);
			}
		}
	}

	async reconcile(): Promise<void> {
		const ctx = this._ctx;
		let acct: BrokerAccount;
		try {
			acct = await ctx.bounded(ctx.deps.broker.account(), "broker");
		} catch (error) {
			// Not ready, no new intent, retried at the next tick (ADR-0064 §7, broker unreachable).
			ctx.ready = false;
			ctx.lastReconcile = 0;
			ctx.emit("reconciliation.error", { error: String(error) });
			return;
		}
		ctx.lastReconcile = ctx.now();
		const diffs = reconciliationDiffs(ctx.state, acct, ctx.deps.limits);
		ctx.mismatch = diffs.length > 0;
		ctx.ready = !ctx.mismatch;
		if (diffs.length) {
			// The store is never "fixed" to match the broker: the operator decides.
			ctx.emit("reconciliation.mismatch", { diffs });
			await this._kill.trigger(null, "reconciliation");
		}
	}

	private _emitBrokerError(order: Order, error: unknown): void {
		this._ctx.emit("broker.error", {
			clientOrderId: order.clientOrderId,
			error: String(error),
		});
	}

	/** Applies the delta of the broker's cumulative fills: the position follows the fills, not the request. */
	private async _apply(order: Order, view: BrokerOrderView): Promise<void> {
		const dQty = applyFill(this._ctx.state, order, view);
		const target = targetStatus(order, view);
		if (
			order.status !== target ||
			(target === "partially_filled" && dQty > 0)
		) {
			if (target === "cancelled" && order.status !== "cancel_requested") {
				this._ctx.move(order, "cancel_requested");
			}
			this._ctx.move(order, target);
		}
		if (target === "broker_rejected") {
			await this._kill.failure(order.symbol);
		}
		if (dQty > 0) {
			await this._kill.checkLimits();
		}
	}

	private async _cancelAtBroker(order: Order): Promise<void> {
		if (order.status === "accepted") {
			return this._ctx.move(order, "expired");
		}
		if (order.status !== "cancel_requested") {
			this._ctx.move(order, "cancel_requested");
		}
		await this._brokerCancel(order, () => true);
	}

	/** Cancels at the broker and applies its fill view when `wanted`; a broker error is emitted, not thrown. */
	private async _brokerCancel(
		order: Order,
		wanted: (view: BrokerOrderView) => boolean
	): Promise<void> {
		try {
			const view = await this._ctx.bounded(
				this._ctx.deps.broker.cancel(order.clientOrderId),
				"broker"
			);
			if (view && wanted(view)) {
				await this._apply(order, view);
			}
		} catch (error) {
			this._emitBrokerError(order, error);
		}
	}
}
