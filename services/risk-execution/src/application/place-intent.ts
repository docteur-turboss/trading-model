import {
	type Intent,
	marketableLimit,
	type Order,
} from "@trading-model/contracts/order-intent";
import { rollDay } from "../domain/accounting";
import { preTradeReject } from "../domain/pre-trade";
import type { ExecutionContext } from "./execution-context";
import type { OrderTracking } from "./order-tracking";
import type { IntentResult } from "./risk-execution";

/**
 * Reads the prices and halted symbols, then queues the pre-trade checks of one
 * intent and its submission; `actor` marks an operator order.
 */
export async function placeIntent(
	ctx: ExecutionContext,
	orders: OrderTracking,
	received: Intent,
	admissible: boolean,
	barMs: number | undefined,
	actor?: string
): Promise<IntentResult> {
	const { limits, broker, mode } = ctx.deps;
	// Read outside the queue: a slow scraper never delays an engage, a cancel or a tick.
	const [halted, read] = await Promise.all([
		ctx.bounded(broker.haltedSymbols(), "broker").catch((error) => {
			ctx.emit("broker.error", { error: String(error) });
			return [received.symbol]; // status unknown: fail closed
		}),
		ctx.fetchPrices([received.symbol], barMs),
	]);
	return ctx.run(async () => {
		const now = ctx.now();
		const clientOrderId = `rx-${received.decisionId}`;
		// First: an existing idempotency key is never rewritten (ADR-0064 §3).
		const first = ctx.state.orders[clientOrderId];
		if (first || ctx.state.seen?.[clientOrderId] !== undefined) {
			return {
				status: "rejected",
				reason: "duplicate_client_order_id",
				clientOrderId,
				// Absent once the order is pruned: only its id is left.
				original: first && { status: first.status, reason: first.reason },
			};
		}
		ctx.markPrices(read, barMs);
		rollDay(ctx.state, now, limits.haltAgeMs);
		// The decision stays on the bar's close; the checks and the fill use the freshest mark (a daily close can be 48 h old).
		const close = read[received.symbol];
		const mark = ctx.state.marks[received.symbol];
		const price = close && mark && mark.at > close.at ? mark : close;
		const intent = actor
			? { ...received, referencePrice: price?.price ?? 0, referenceAt: now }
			: received;
		const rejected = preTradeReject({
			intent,
			limits,
			state: ctx.state,
			now,
			admissible,
			barMs,
			reconciled: ctx.ready,
			halted,
			price,
			operator: actor !== undefined,
		});
		const reason =
			rejected ?? (ctx.isHeld(received.symbol, close) ? "price_jump" : null);
		const order: Order = {
			clientOrderId,
			decisionId: intent.decisionId,
			symbol: intent.symbol,
			side: intent.side,
			quantity: intent.quantity,
			limitPrice:
				intent.limitPrice ??
				(price && marketableLimit(intent.side, price.price, limits)),
			// The price read by the service: the paper broker fills at it, never at the intent's.
			referencePrice: price?.price ?? 0,
			status: "received",
			filledQty: 0,
			quoteQty: 0,
			fee: 0,
			createdAt: now,
			mode,
			modelVersion: intent.model.version,
			actor,
		};
		ctx.state.orders[clientOrderId] = order;
		if (reason) {
			order.reason = reason;
			ctx.move(order, "rejected");
			await ctx.save();
			return { status: "rejected", reason, clientOrderId };
		}
		ctx.move(order, "accepted");
		// `submit` saves before calling the broker: the idempotency key is durable first.
		await orders.submit(order);
		return { status: order.status, clientOrderId };
	});
}
