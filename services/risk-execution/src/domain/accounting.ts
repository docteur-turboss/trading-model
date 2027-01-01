import type { Order } from "@trading-model/contracts/order-intent";
import type { RiskLimits } from "./limits";
import type { BrokerAccount, BrokerOrderView, MarketPrice } from "./ports";
import { dailyLoss, symbolLoss } from "./pre-trade";
import {
	equity,
	grossExposure,
	isOpen,
	type RiskState,
	utcDate,
} from "./state";

/** Kill switch target: the whole book, or one symbol (never a symbol scope without a symbol). */
export type KillTarget =
	{ scope: "global" } | { scope: "symbol"; symbol: string };

/** `modelVersion` of the orders no promoted model placed: they move the position, never the model's tracking. */
const NON_MODEL_VERSIONS: readonly string[] = ["kill-switch", "operator"];

/** Books the delta of the broker's cumulative fills (cash, position, day flow, order totals). Returns the filled delta. */
export function applyFill(
	state: RiskState,
	order: Order,
	view: BrokerOrderView
): number {
	const dQty = view.filledQty - order.filledQty;
	if (dQty <= 0) {
		return dQty;
	}
	const dQuote = view.quoteQty - order.quoteQty;
	const dFee = view.fee - order.fee;
	const sign = order.side === "buy" ? 1 : -1;
	state.day.symbols[order.symbol] ??= {
		startValue:
			(state.positions[order.symbol] ?? 0) *
			(state.marks[order.symbol]?.price ?? 0),
		flow: 0,
	};
	state.day.symbols[order.symbol].flow += -sign * dQuote - dFee;
	state.cash += -sign * dQuote - dFee;
	state.day.fees = (state.day.fees ?? 0) + dFee;
	if (order.modelVersion) {
		state.models ??= {};
		let model = state.models[order.symbol];
		// An exit or operator fill keeps the tracked model (its P&L stays consistent with its position).
		if (
			model?.version !== order.modelVersion &&
			!NON_MODEL_VERSIONS.includes(order.modelVersion)
		) {
			// A new version inherits the position, bought at the mark: its P&L starts at 0.
			const qty = state.positions[order.symbol] ?? 0;
			const flow = -qty * (state.marks[order.symbol]?.price ?? 0);
			model = { version: order.modelVersion, flow, qty, peak: 0 };
			state.models[order.symbol] = model;
		}
		if (model) {
			model.flow += -sign * dQuote - dFee;
			model.qty += sign * dQty;
		}
	}
	state.positions[order.symbol] =
		(state.positions[order.symbol] ?? 0) + sign * dQty;
	Object.assign(order, {
		filledQty: view.filledQty,
		quoteQty: view.quoteQty,
		fee: view.fee,
	});
	return dQty;
}

/** P&L (cash flow plus the model's quantity at its mark) and drawdown from its peak, per symbol; raises the peak. */
export function modelPerformance(
	state: RiskState
): { symbol: string; version: string; pnl: number; drawdown: number }[] {
	return Object.entries(state.models ?? {}).map(([symbol, model]) => {
		const pnl = model.flow + model.qty * (state.marks[symbol]?.price ?? 0);
		model.peak = Math.max(model.peak, pnl);
		return { symbol, version: model.version, pnl, drawdown: model.peak - pnl };
	});
}

/** Raises the high-water mark, then lists the limits broken, in engagement order: daily loss, drawdown, symbols. */
export function limitBreaches(
	state: RiskState,
	limits: RiskLimits
): { symbol: string | null; reason: string }[] {
	const eq = equity(state);
	state.hwm = Math.max(state.hwm, eq);
	const cap = limits.allocatedCapital;
	const out: { symbol: string | null; reason: string }[] = [];
	if (dailyLoss(state) >= limits.dailyLossPct * cap) {
		out.push({ symbol: null, reason: "daily_loss" });
	}
	if (state.hwm - eq >= limits.drawdownPct * cap) {
		out.push({ symbol: null, reason: "drawdown" });
	}
	if (eq < (1 - limits.cumulativeLossPct) * cap) {
		out.push({ symbol: null, reason: "cumulative_loss" });
	}
	for (const symbol of Object.keys(state.day.symbols)) {
		if (symbolLoss(state, symbol) >= limits.symbolDailyLossPct * cap) {
			out.push({ symbol, reason: "daily_loss_symbol" });
		}
	}
	return out;
}

/** One UTC day of the portfolio, totals only (the daily statement, never the positions). */
export interface DailyRow {
	equity: number;
	cash: number;
	/** Gross value of the open positions. */
	invested: number;
	/** The day's P&L split by sign: one of the two is 0. */
	gain: number;
	loss: number;
	/** Deepest fall from the high-water mark seen that day, as a fraction of it. */
	worstDrawdown: number;
	/** The day's fees and order counts (`state.day`); absent from rows written before #5396. */
	fees?: number;
	ordersFilled?: number;
	ordersRejected?: number;
}

/** The row of the current day from the state, keeping the worst drawdown of the earlier rows of that day. */
export function dailyRow(state: RiskState, previous?: DailyRow): DailyRow {
	const eq = equity(state);
	const pnl = eq - state.day.startEquity;
	return {
		equity: eq,
		cash: state.cash,
		invested: grossExposure(state),
		gain: Math.max(0, pnl),
		loss: Math.max(0, -pnl),
		worstDrawdown: Math.max(
			previous?.worstDrawdown ?? 0,
			state.hwm > 0 ? (state.hwm - eq) / state.hwm : 0
		),
		fees: state.day.fees ?? 0,
		ordersFilled: state.day.filled ?? 0,
		ordersRejected: state.day.rejected ?? 0,
	};
}

const YEAR_MS = 365 * 86_400_000;

/** Net loss of the last 365 days, today included (0 when ahead). */
export function yearLoss(state: RiskState): number {
	const closed = Object.values(state.dayPnl ?? {}).reduce(
		(sum, day) => sum + day,
		0
	);
	return Math.max(0, state.day.startEquity - equity(state) - closed);
}

/** Whether a mark is older than its max age (`haltAgeMs` when it has none). */
export function isStale(
	mark: MarketPrice,
	now: number,
	haltAgeMs: number
): boolean {
	return now - mark.at > (mark.maxAgeMs ?? haltAgeMs);
}

/**
 * Starts a new UTC day when the date changed: day start equity and per-symbol start values.
 * Deferred while a held position's mark is older than its max age: the baseline is never priced on stale marks.
 */
export function rollDay(
	state: RiskState,
	now: number,
	haltAgeMs: number
): void {
	const date = utcDate(now);
	if (state.day.date === date) {
		return;
	}
	const staleHeld = Object.entries(state.positions).some(
		([sym, qty]) =>
			qty !== 0 &&
			Boolean(state.marks[sym]) &&
			isStale(state.marks[sym], now, haltAgeMs)
	);
	if (staleHeld) {
		return;
	}
	const pnl = state.dayPnl ?? {};
	pnl[state.day.date] = equity(state) - state.day.startEquity;
	for (const old of Object.keys(pnl)) {
		if (Date.parse(old) < now - YEAR_MS) {
			delete pnl[old];
		}
	}
	state.dayPnl = pnl;
	state.day = {
		date,
		startEquity: equity(state),
		symbols: Object.fromEntries(
			Object.entries(state.positions).map(([sym, qty]) => [
				sym,
				{ startValue: qty * (state.marks[sym]?.price ?? 0), flow: 0 },
			])
		),
	};
}

/** Differences between our state and the broker account; the store is never fixed to match. */
export function reconciliationDiffs(
	state: RiskState,
	account: BrokerAccount,
	limits: RiskLimits
): string[] {
	const diffs: string[] = [];
	for (const sym of new Set([
		...Object.keys(state.positions),
		...Object.keys(account.positions),
	])) {
		if (
			Math.abs((state.positions[sym] ?? 0) - (account.positions[sym] ?? 0)) >
			1e-9
		) {
			diffs.push(`position:${sym}`);
		}
	}
	const ours = Object.values(state.orders).filter(isOpen);
	const brokerOpen = new Set(account.openOrders);
	if (
		ours.length !== brokerOpen.size ||
		ours.some((order) => !brokerOpen.has(order.clientOrderId))
	) {
		diffs.push("open_orders");
	}
	if (
		Math.abs(state.cash - account.cash) >
		limits.balanceTolerancePct * limits.allocatedCapital
	) {
		diffs.push("balance");
	}
	return diffs;
}
