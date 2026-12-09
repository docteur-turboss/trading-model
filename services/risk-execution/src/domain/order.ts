import type { Order, OrderStatus } from "@trading-model/contracts/order-intent";

/** Closed table of ADR-0064 §3: any other transition is an error. */
const TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
	received: ["rejected", "accepted"],
	accepted: ["submitted", "unknown", "cancel_requested", "expired"],
	submitted: [
		"acknowledged",
		"broker_rejected",
		"unknown",
		"partially_filled",
		"filled",
		"cancel_requested",
	],
	acknowledged: [
		"broker_rejected",
		"partially_filled",
		"filled",
		"cancel_requested",
		"expired",
	],
	unknown: [
		"acknowledged",
		"broker_rejected",
		"partially_filled",
		"filled",
		"cancel_requested",
		"expired",
	],
	partially_filled: [
		"partially_filled",
		"filled",
		"cancel_requested",
		"expired",
	],
	cancel_requested: ["cancelled", "partially_filled", "filled", "expired"],
	rejected: [],
	broker_rejected: [],
	filled: [],
	cancelled: [],
	expired: [],
};

export const FINAL: ReadonlySet<OrderStatus> = new Set(
	(Object.keys(TRANSITIONS) as OrderStatus[]).filter(
		(status) => TRANSITIONS[status].length === 0
	)
);

export function transition(order: Order, to: OrderStatus): void {
	if (!TRANSITIONS[order.status].includes(to)) {
		throw new Error(
			`Illegal order transition ${order.status} -> ${to} (${order.clientOrderId})`
		);
	}
	order.status = to;
}
