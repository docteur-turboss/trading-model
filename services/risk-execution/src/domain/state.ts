import type { Order } from "@trading-model/contracts/order-intent";
import { FINAL } from "./order";
import type { MarketPrice } from "./ports";

export interface RiskState {
	killSwitch: {
		global: string | null;
		/** Symbol -> reason. */
		symbols: Record<string, string>;
	};
	orders: Record<string, Order>;
	/** clientOrderId -> createdAt of purged final orders, kept SEEN_HORIZON_MS so a late replay stays a duplicate (ADR-0064 §3). */
	seen?: Record<string, number>;
	/** Broker rejections and errors inside the reject window, so a restart does not reset the reject storm trigger. */
	failures?: { at: number; symbol: string }[];
	cash: number;
	positions: Record<string, number>;
	marks: Record<string, MarketPrice>;
	hwm: number;
	/** Per symbol, the model whose fills are booked: cash flow incl. fees, net quantity, highest P&L seen (marked at the last prices). */
	models?: Record<
		string,
		{ version: string; flow: number; qty: number; peak: number }
	>;
	/** Day P&L of the closed UTC days of the last 365 (loss budget, policy §3). */
	dayPnl?: Record<string, number>;
	day: {
		date: string;
		startEquity: number;
		/** Per symbol since 00:00 UTC: position value at the start, net cash flow incl. fees. */
		symbols: Record<string, { startValue: number; flow: number }>;
		/** Since 00:00 UTC: fees paid, orders that reached `filled`, orders refused (pre-trade or broker). */
		fees?: number;
		filled?: number;
		rejected?: number;
	};
}

export const SEEN_HORIZON_MS = 7 * 86_400_000;

export function newState(capital: number, now: number): RiskState {
	return {
		killSwitch: { global: null, symbols: {} },
		orders: {},
		cash: capital,
		positions: {},
		marks: {},
		hwm: capital,
		day: { date: utcDate(now), startEquity: capital, symbols: {} },
	};
}

export const utcDate = (ms: number): string =>
	new Date(ms).toISOString().slice(0, 10);

export const isOpen = (order: Order): boolean =>
	order.status !== "received" && !FINAL.has(order.status);

/** Net market value of the positions at their last marks: shorts offset longs, as equity needs. */
function exposure(state: RiskState): number {
	let total = 0;
	for (const [symbol, qty] of Object.entries(state.positions)) {
		total += qty * (state.marks[symbol]?.price ?? 0);
	}
	return total;
}

/** Sum of the absolute position values (the global exposure of ADR-0064). */
export function grossExposure(state: RiskState): number {
	let total = 0;
	for (const [symbol, qty] of Object.entries(state.positions)) {
		total += Math.abs(qty) * (state.marks[symbol]?.price ?? 0);
	}
	return total;
}

export function equity(state: RiskState): number {
	return state.cash + exposure(state);
}

/**
 * Position per symbol with the open orders of one side counted as filled
 * (ADR-0064 §2, worst case): an open order of the other side never hedges.
 */
export function projectedPositions(
	state: RiskState,
	side: Order["side"]
): Record<string, number> {
	const out = { ...state.positions };
	for (const order of Object.values(state.orders)) {
		if (isOpen(order) && order.side === side) {
			out[order.symbol] =
				(out[order.symbol] ?? 0) +
				(order.side === "buy" ? 1 : -1) * (order.quantity - order.filledQty);
		}
	}
	return out;
}

export function symbolPnl(state: RiskState, symbol: string): number {
	const entry = state.day.symbols[symbol];
	const value =
		(state.positions[symbol] ?? 0) * (state.marks[symbol]?.price ?? 0);
	return entry ? value + entry.flow - entry.startValue : 0;
}

/** Moves final orders older than `keepMs` into `seen`, and drops `seen` entries past SEEN_HORIZON_MS. */
export function pruneFinalOrders(
	state: RiskState,
	now: number,
	keepMs: number
): void {
	const seen = state.seen ?? {};
	state.seen = seen;
	for (const [id, order] of Object.entries(state.orders)) {
		if (FINAL.has(order.status) && order.createdAt < now - keepMs) {
			seen[id] = order.createdAt;
			delete state.orders[id];
		}
	}
	for (const [id, at] of Object.entries(seen)) {
		if (at < now - SEEN_HORIZON_MS) {
			delete seen[id];
		}
	}
}
