import { rollDay } from "../domain/accounting";
import { isOpen } from "../domain/state";
import type { ExecutionContext } from "./execution-context";
import type { KillSwitch } from "./kill-switch";
import type { OrderTracking } from "./order-tracking";

const RECONCILE_EVERY_MS = 300_000;

/** Marks the prices read beforehand (outside the queue), then expiry, unknown orders, stale data, loss limits, reconciliation. Called inside the queue. */
export async function runTick(
	ctx: ExecutionContext,
	orders: OrderTracking,
	kill: KillSwitch,
	prices: Awaited<ReturnType<ExecutionContext["fetchPrices"]>>
): Promise<void> {
	const { limits } = ctx.deps;
	const now = ctx.now();
	ctx.markPrices(prices);
	rollDay(ctx.state, now, limits.haltAgeMs);
	for (const order of Object.values(ctx.state.orders).filter(isOpen)) {
		if (order.status !== "accepted") {
			await orders.resolve(order);
		}
		if (isOpen(order) && now - order.createdAt > limits.orderTtlMs) {
			await orders.expire(order);
		}
	}
	await kill.checkStale(now);
	await kill.checkLimits();
	if (now - ctx.lastReconcile >= RECONCILE_EVERY_MS) {
		await orders.reconcile();
	}
	await ctx.save();
}
