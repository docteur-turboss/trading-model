import { randomUUID } from "node:crypto";
import {
	type Intent,
	type Order,
	POSITION_EPSILON,
} from "@trading-model/contracts/order-intent";
import {
	RISK_INTENT_DURATION_SECONDS,
	RISK_MODEL_TEST_DRAWDOWN_RATIO,
} from "../config/metrics";
import {
	type DailyRow,
	isStale,
	type KillTarget,
	modelPerformance,
} from "../domain/accounting";
import { HARD_CEILINGS, type RiskLimits } from "../domain/limits";
import type {
	AdmissionPort,
	BrokerPort,
	PricePort,
	SectorPort,
	StatePort,
} from "../domain/ports";
import { dailyLoss } from "../domain/pre-trade";
import {
	equity,
	grossExposure,
	isOpen,
	newState,
	projectedPositions,
	type RiskState,
} from "../domain/state";
import { ExecutionContext } from "./execution-context";
import { KillSwitch } from "./kill-switch";
import { OrderTracking } from "./order-tracking";
import { placeIntent } from "./place-intent";
import { runTick } from "./tick";

export { RearmRefusedError } from "./kill-switch";

export interface RiskExecutionDeps {
	limits: RiskLimits;
	broker: BrokerPort;
	store: StatePort<RiskState>;
	/** Daily statement, date UTC -> row, kept from the first day on (`portfolio-daily.json`). */
	daily?: StatePort<Record<string, DailyRow>>;
	admission: AdmissionPort;
	/** The only source of the marks, the price age and the price checks (ADR-0064 §7). */
	prices: PricePort;
	/** Sector of each position in `portfolio`, display only (ADR-0076); absent: every sector unknown. */
	sectors?: SectorPort;
	mode: "paper" | "live";
	/** Only this actor re-arms after the drawdown stop (policy §4.4). */
	ownerActor: string;
	now?: () => number;
	/** Every transition, engagement and rejection, with the mode (audit trail, ADR-0064 §3). */
	emit?: (event: string, fields: Record<string, unknown>) => void;
	/** Resolves when every emitted event is on disk; `save` waits for it after the state write (events never describe an unsaved state), so a crash in between can lose that transition's events: the saved state is the resume contract (ADR-0064). */
	flushed?: () => Promise<void>;
}

export interface IntentResult {
	status: Order["status"];
	clientOrderId: string;
	reason?: string;
	/** On `duplicate_client_order_id`: the order already recorded under this id, while it is kept. */
	original?: Pick<Order, "status" | "reason">;
}

/** Minimal shape `start()` relies on; anything else is treated as unreadable. */
function hasStateShape(state: RiskState): boolean {
	const isObject = (value: unknown) =>
		typeof value === "object" && value !== null;
	return (
		isObject(state.orders) &&
		isObject(state.positions) &&
		isObject(state.killSwitch) &&
		isObject(state.day) &&
		isObject(state.marks) &&
		typeof state.cash === "number" &&
		typeof state.hwm === "number"
	);
}

/** The Risk/Execution context of ADR-0064: the only owner of the order flow. */
export class RiskExecution {
	private readonly _ctx: ExecutionContext;
	private readonly _kill: KillSwitch;
	private readonly _orders: OrderTracking;
	private _ticking?: Promise<void>;
	/** Version whose test drawdown series is exposed, per symbol (one series per symbol). */
	private readonly _drawdownVersion = new Map<string, string>();

	constructor(private readonly _d: RiskExecutionDeps) {
		this._ctx = new ExecutionContext(_d);
		this._kill = new KillSwitch(
			this._ctx,
			(symbol) => this._orders.cancelOpen(symbol),
			(symbol) => this._orders.exitPositions(symbol)
		);
		this._orders = new OrderTracking(this._ctx, this._kill);
		// Series at 0 from start: rate() sees the first intent after a pod start (RiskIntentSlow).
		RISK_INTENT_DURATION_SECONDS.zero({ mode: _d.mode });
	}

	/**
	 * Loads the state, finishes interrupted orders, then reconciles. Fail closed:
	 * unreadable, global switch on for good; missing (first install or lost
	 * volume, indistinguishable), global switch on until an operator re-arms.
	 */
	start(): Promise<void> {
		const ctx = this._ctx;
		return ctx.run(async () => {
			ctx.emit("limits.loaded", { limits: this._d.limits });
			const now = ctx.now();
			try {
				const loaded = await this._d.store.load();
				if (loaded && !hasStateShape(loaded)) {
					throw new Error("state file has an invalid shape");
				}
				ctx.state = loaded ?? newState(this._d.limits.allocatedCapital, now);
				if (!loaded) {
					await this._kill.trigger(null, "state_missing");
				}
			} catch (error) {
				ctx.broken = true;
				ctx.state = newState(this._d.limits.allocatedCapital, now);
				ctx.state.killSwitch.global = "state_unreadable";
				ctx.emit("kill_switch.engaged", {
					scope: "global",
					reason: "state_unreadable",
					error: String(error),
				});
				return;
			}
			await ctx.loadDaily();
			const orders = Object.values(ctx.state.orders);
			for (const order of orders) {
				if (
					["submitted", "unknown", "cancel_requested"].includes(order.status)
				) {
					await this._orders.resolve(order);
				}
			}
			await this._orders.reconcile();
			await ctx.save();
		});
	}

	/** Ready once the first reconciliation passed (ADR-0064 §4). */
	isReady(): boolean {
		return this._ctx.ready && !this._ctx.broken;
	}

	status() {
		const { state, mismatch } = this._ctx;
		return {
			mode: this._d.mode,
			ready: this.isReady(),
			mismatch,
			killSwitch: state.killSwitch,
			/** The object `risk.limits.loaded` carries. */
			limits: this._d.limits,
			equity: equity(state),
			/** Drawdown from the high-water mark over its limit (drawdownPct × allocatedCapital): 1 = limit. */
			drawdownRatio:
				Math.max(0, state.hwm - equity(state)) /
				(this._d.limits.drawdownPct * this._d.limits.allocatedCapital),
			exposureRatio: grossExposure(state) / this._d.limits.allocatedCapital,
			dailyLoss: dailyLoss(state),
			// `days` since the ledger started and `fees` paid since: 0 before the first reconciliation.
			days: this._ctx.ledger
				? (this._ctx.now() - this._ctx.ledger.startedAt) / 86_400_000
				: 0,
			fees: this._ctx.ledger?.fees ?? 0,
			openOrders: Object.values(state.orders).filter(isOpen).length,
			positions: state.positions,
			/** Per symbol: the promoted model's P&L and its drawdown over the allocated capital. */
			models: modelPerformance(state).map(({ drawdown, ...model }) => ({
				...model,
				drawdownRatio: drawdown / this._d.limits.allocatedCapital,
			})),
			/** Oldest mark age, less the tolerance its model's bars add past `haltAgeMs`' ceiling (15 min). */
			oldestPriceAgeSeconds: Math.max(
				0,
				...this._ctx.pricedSymbols().map((sym) => {
					const { at, maxAgeMs = 0 } = state.marks[sym];
					const extraMs = Math.max(0, maxAgeMs - HARD_CEILINGS.haltAgeMs);
					return (this._ctx.now() - at - extraMs) / 1000;
				})
			),
		};
	}

	/** Executed position of `symbol` and what its open orders may still fill, per side. */
	position(symbol: string) {
		const { state } = this._ctx;
		const quantity = state.positions[symbol] ?? 0;
		const projected = (side: "buy" | "sell") =>
			projectedPositions(state, side)[symbol] ?? 0;
		return {
			symbol,
			quantity,
			openBuy: projected("buy") - quantity,
			openSell: quantity - projected("sell"),
		};
	}

	/** The whole paper book at the last marks, open positions paged by symbol. */
	portfolio({ after, limit }: { after?: string; limit: number }) {
		const { state } = this._ctx;
		const now = this._ctx.now();
		const open = Object.keys(state.positions)
			.filter((sym) => Math.abs(state.positions[sym]) > POSITION_EPSILON)
			.sort();
		const markStale = (sym: string) =>
			!state.marks[sym] ||
			isStale(state.marks[sym], now, this._d.limits.haltAgeMs);
		const sectors = this._d.sectors?.current();
		const page = open
			.filter((sym) => !after || sym > after)
			.slice(0, limit + 1);
		const rows = page.slice(0, limit).map((symbol) => {
			const quantity = state.positions[symbol];
			const mark = state.marks[symbol];
			return {
				symbol,
				quantity,
				price: mark?.price ?? null,
				value: mark ? quantity * mark.price : null,
				priceAt: mark ? new Date(mark.at).toISOString() : null,
				stale: markStale(symbol),
				sector: sectors?.sectors[symbol] ?? null,
			};
		});
		return {
			asOf: new Date(now).toISOString(),
			cash: state.cash,
			equity: equity(state),
			dailyPnl: equity(state) - state.day.startEquity,
			stale: open.some(markStale),
			sectors: {
				status: sectors?.status ?? "unknown",
				at: sectors?.at ? new Date(sectors.at).toISOString() : null,
			},
			positions: rows,
			nextCursor: page.length > limit ? rows[rows.length - 1].symbol : null,
		};
	}

	/**
	 * The daily statement between two UTC dates (inclusive, either optional), oldest first; a day the service did not record is absent.
	 * `exposure` is invested over equity at the day's last record; `totals` sum the days, `averageExposure` is the mean of their exposures.
	 */
	history({ from, to }: { from?: string; to?: string }) {
		const days = Object.entries(this._ctx.daily)
			.filter(([date]) => (!from || date >= from) && (!to || date <= to))
			.sort(([first], [second]) => first.localeCompare(second))
			.map(([date, row]) => ({
				date,
				fees: 0,
				ordersFilled: 0,
				ordersRejected: 0,
				...row,
				exposure: row.equity > 0 ? row.invested / row.equity : 0,
			}));
		const sum = (pick: (day: (typeof days)[number]) => number) =>
			days.reduce((total, day) => total + pick(day), 0);
		return {
			unreadable: this._ctx.dailyUnreadable,
			days,
			totals: {
				fees: sum((day) => day.fees),
				averageExposure: days.length
					? sum((day) => day.exposure) / days.length
					: 0,
				ordersFilled: sum((day) => day.ordersFilled),
				ordersRejected: sum((day) => day.ordersRejected),
			},
		};
	}

	async submitIntent(intent: Intent): Promise<IntentResult> {
		const end = RISK_INTENT_DURATION_SECONDS.startTimer({ mode: this._d.mode });
		try {
			return await this._submitIntent(intent);
		} finally {
			end();
		}
	}

	private async _submitIntent(intent: Intent): Promise<IntentResult> {
		// Artifact read outside the queue: a slow volume never delays an engage, a cancel or a tick.
		const { admissible, barMs, testDrawdownRatio } = await this._ctx
			.bounded(
				this._d.admission.admission(intent.model.symbol, intent.model.version),
				"admission"
			)
			.catch((error): Awaited<ReturnType<AdmissionPort["admission"]>> => {
				this._ctx.emit("admission.error", { error: String(error) });
				return { admissible: false }; // fail closed
			});
		if (testDrawdownRatio !== undefined) {
			const { symbol, version } = intent.model;
			const previous = this._drawdownVersion.get(symbol);
			if (previous !== undefined && previous !== version) {
				RISK_MODEL_TEST_DRAWDOWN_RATIO.remove({
					mode: this._d.mode,
					symbol,
					model_version: previous,
				});
			}
			this._drawdownVersion.set(symbol, version);
			RISK_MODEL_TEST_DRAWDOWN_RATIO.set(
				{ mode: this._d.mode, symbol, model_version: version },
				testDrawdownRatio
			);
		}
		return placeIntent(this._ctx, this._orders, intent, admissible, barMs);
	}

	/**
	 * Operator reduction (policy §4.1, ADR-0064 §5): a sell of a long, or a buy
	 * covering a short, of at most the position net of the open orders of that
	 * side; the only order the kill switch lets through.
	 * Every other pre-trade check applies, priced at the service's own price.
	 */
	reduce(
		symbol: string,
		quantity: number,
		actor: string,
		limitPrice?: number
	): Promise<IntentResult> {
		return placeIntent(
			this._ctx,
			this._orders,
			{
				decisionId: `reduce-${randomUUID()}`,
				symbol,
				side:
					(this._ctx.state.positions[symbol] ?? 0) < -POSITION_EPSILON
						? "buy"
						: "sell",
				quantity,
				limitPrice,
				// Both set from the service's own price when the order is checked.
				referencePrice: 0,
				referenceAt: 0,
				model: { symbol, version: "operator" },
			},
			true,
			undefined,
			actor
		);
	}

	/** Resolves once every operation queued so far has run. */
	idle(): Promise<void> {
		return this._ctx.run(() => Promise.resolve());
	}

	tick(): Promise<void> {
		// One tick at a time: the timer never stacks entries behind a slow one.
		// The price read stays out of the queue: a slow scraper must not hold intents behind it.
		this._ticking ??= this._ctx
			.fetchPrices(Object.keys(this._ctx.deps.limits.instruments))
			.then((prices) =>
				this._ctx.run(() =>
					runTick(this._ctx, this._orders, this._kill, prices)
				)
			)
			.finally(() => {
				this._ticking = undefined;
			});
		return this._ticking;
	}

	engage(scope: KillTarget, reason: string, actor: string): Promise<void> {
		return this._kill.engage(scope, reason, actor);
	}

	auditLost(): Promise<void> {
		return this._kill.auditLost();
	}

	rearm(target: KillTarget, reason: string, actor: string): Promise<void> {
		return this._kill.rearm(target, reason, actor);
	}

	/** Always allowed, kill switch included. */
	cancel(clientOrderId: string): Promise<Order["status"] | "not_found"> {
		return this._orders.cancel(clientOrderId);
	}
}
