import {
	type Intent,
	marketableLimit,
	POSITION_EPSILON,
} from "@trading-model/contracts/order-intent";
import type { RiskLimits } from "./limits";
import type { MarketPrice } from "./ports";
import {
	equity,
	isOpen,
	projectedPositions,
	type RiskState,
	symbolPnl,
} from "./state";

export interface PreTradeContext {
	intent: Intent;
	limits: RiskLimits;
	state: RiskState;
	now: number;
	admissible: boolean;
	/** The last reconciliation passed: none after a broker error until one does (ADR-0064 §7). */
	reconciled: boolean;
	/** Instruments the exchange reports as not in trading status. */
	halted: readonly string[];
	/** The service's own price of the intent symbol, read for this intent; absent when the read failed or found none. */
	price?: MarketPrice;
	/** Bar length of the intent's model: its price is stale after 2 bars (`haltAgeMs` when absent). */
	barMs?: number;
	/** Operator reduction (`POST /v1/admin/reduce`, policy §4.1): a sell that alone passes the kill switch. */
	operator?: boolean;
}

/** A context whose own price passed its age check: every amount below is valued at `market`. */
type PricedContext = PreTradeContext & { market: number };

/** Reason codes: the first failing check rejects the intent (ADR-0064 §2). */
export function preTradeReject(ctx: PreTradeContext): string | null {
	const gate = gateReject(ctx);
	if (gate) {
		return gate;
	}
	const { price } = ctx;
	if (
		!price ||
		ctx.now - price.at > (ctx.barMs ? 2 * ctx.barMs : ctx.limits.haltAgeMs)
	) {
		return "stale_price";
	}
	const priced = { ...ctx, market: price.price };
	return (
		priceReject(priced) ??
		exposureReject(priced) ??
		balanceReject(priced) ??
		rateReject(priced) ??
		lossReject(priced)
	);
}

export { marketableLimit };

const orderPrice = ({ intent, market, limits }: PricedContext): number =>
	intent.limitPrice ?? marketableLimit(intent.side, market, limits);

/** Clock skew accepted on a timestamp pushed by a caller. */
const CLOCK_SKEW_MS = 5000;

function gateReject(ctx: PreTradeContext): string | null {
	const { intent, limits, state, now } = ctx;
	const instrument = limits.instruments[intent.symbol];
	if (
		(state.killSwitch.global || state.killSwitch.symbols[intent.symbol]) &&
		!(ctx.operator && intent.side === "sell")
	) {
		return "kill_switch";
	}
	if (!ctx.reconciled) {
		return "not_reconciled";
	}
	if (intent.model.symbol !== intent.symbol) {
		return "model_symbol_mismatch";
	}
	if (!ctx.admissible) {
		return "model_not_admitted";
	}
	if (!instrument) {
		return "instrument_not_allowed";
	}
	if (ctx.halted.includes(intent.symbol)) {
		return "instrument_halted";
	}
	if (
		intent.referenceAt > now + CLOCK_SKEW_MS ||
		now - intent.referenceAt > limits.maxIntentAgeMs
	) {
		return "stale_intent";
	}
	if (intent.quantity > instrument.maxQuantity) {
		return "max_quantity";
	}
	return null;
}

function priceReject(ctx: PricedContext): string | null {
	const { intent, limits, market } = ctx;
	if (
		intent.quantity * orderPrice(ctx) >
		limits.orderNotionalPct * limits.allocatedCapital
	) {
		return "max_notional";
	}
	if (
		intent.limitPrice !== undefined &&
		Math.abs(intent.limitPrice / market - 1) > limits.priceBandPct
	) {
		return "price_band";
	}
	// The intent's price is only compared: a caller far from the market is wrong or stale.
	if (Math.abs(intent.referencePrice / market - 1) > limits.priceBandPct) {
		return "price_gap";
	}
	return null;
}

function exposureReject(ctx: PricedContext): string | null {
	const { intent, limits, state } = ctx;
	const at = orderPrice(ctx);
	const cap = limits.allocatedCapital;
	const signed = intent.side === "buy" ? intent.quantity : -intent.quantity;
	const left = (projectedPositions(state, "sell")[intent.symbol] ?? 0) + signed;
	// Only the hedge instrument goes short, never by an operator reduction.
	const maxShort =
		intent.symbol === limits.hedgeSymbol && !ctx.operator
			? limits.maxHedgeFraction * cap
			: 0;
	if (intent.side === "sell" && left < -POSITION_EPSILON) {
		if (maxShort === 0) {
			return "short_selling";
		}
		if (-left * at > maxShort) {
			return "max_hedge";
		}
	}
	// A sell, or a buy covering a short, only lowers exposure: it passes caps still exceeded after it (policy §4.1).
	if (
		intent.side === "sell" ||
		(projectedPositions(state, "buy")[intent.symbol] ?? 0) + signed <=
			POSITION_EPSILON
	) {
		return null;
	}
	const projected = projectedPositions(state, "buy");
	const after = (projected[intent.symbol] ?? 0) + signed;
	if (after * at > limits.instrumentExposurePct * cap) {
		return "instrument_exposure";
	}
	projected[intent.symbol] = after;
	let global = 0;
	for (const [symbol, qty] of Object.entries(projected)) {
		global +=
			Math.abs(qty) *
			(symbol === intent.symbol ? at : (state.marks[symbol]?.price ?? 0));
	}
	if (global > limits.globalExposurePct * cap) {
		return "global_exposure";
	}
	return global > limits.maxLeverage * equity(state) ? "leverage" : null;
}

function balanceReject(ctx: PricedContext): string | null {
	const { intent, limits, state } = ctx;
	if (intent.side !== "buy") {
		return null;
	}
	const reserved = Object.values(state.orders)
		.filter((order) => isOpen(order) && order.side === "buy")
		.reduce(
			(sum, order) =>
				sum +
				(order.quantity - order.filledQty) *
					(order.limitPrice ?? order.referencePrice),
			0
		);
	const credit = (limits.maxLeverage - 1) * Math.max(0, equity(state));
	return state.cash + credit - reserved <
		intent.quantity *
			orderPrice(ctx) *
			(1 + (limits.feeBps + limits.slippageBps) / 10_000)
		? "insufficient_balance"
		: null;
}

function rateReject(ctx: PreTradeContext): string | null {
	const { intent, limits, state, now } = ctx;
	const recent = Object.values(state.orders).filter(
		(order) => now - order.createdAt < 60_000 && order.status !== "rejected"
	);
	if (
		recent.filter((order) => order.symbol === intent.symbol).length >=
		limits.ordersPerMinutePerSymbol
	) {
		return "rate_symbol";
	}
	if (recent.length >= limits.ordersPerMinuteGlobal) {
		return "rate_global";
	}
	const dup = Object.values(state.orders).some(
		(order) =>
			order.symbol === intent.symbol &&
			order.side === intent.side &&
			order.quantity === intent.quantity &&
			now - order.createdAt < limits.duplicateWindowMs &&
			order.status !== "rejected"
	);
	return dup && !intent.allowRepeat ? "duplicate_window" : null;
}

function lossReject(ctx: PricedContext): string | null {
	const { intent, limits, state, market } = ctx;
	// A sell opening a short adds risk like a buy.
	if (
		intent.side !== "buy" &&
		(state.positions[intent.symbol] ?? 0) >= intent.quantity
	) {
		return null;
	}
	const cap = limits.allocatedCapital;
	// Worst case: filled at the far end of the band, marked back to the market price (policy §3).
	const worst = intent.quantity * market * limits.priceBandPct;
	if (dailyLoss(state) + worst >= limits.dailyLossPct * cap) {
		return "loss_limit_daily";
	}
	return symbolLoss(state, intent.symbol) + worst >=
		limits.symbolDailyLossPct * cap
		? "loss_limit_symbol"
		: null;
}

export const dailyLoss = (state: RiskState): number =>
	Math.max(0, state.day.startEquity - equity(state));
export const symbolLoss = (state: RiskState, symbol: string): number =>
	Math.max(0, -symbolPnl(state, symbol));
