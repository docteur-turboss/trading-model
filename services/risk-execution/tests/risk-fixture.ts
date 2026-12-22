import { beforeEach } from "@jest/globals";
import type { Intent, Order } from "@trading-model/contracts/order-intent";
import { PaperBroker } from "../src/adapters/outbound/paper-broker";
import {
	RiskExecution,
	type RiskExecutionDeps,
} from "../src/application/risk-execution";
import type { KillTarget } from "../src/domain/accounting";
import {
	DEFAULT_FEE_BPS,
	DEFAULT_SLIPPAGE_BPS,
	RiskLimits,
} from "../src/domain/limits";
import type { BrokerPort, StatePort } from "../src/domain/ports";
import { preTradeReject } from "../src/domain/pre-trade";
import { newState, type RiskState } from "../src/domain/state";
import { RestingBroker } from "./resting-broker";

export const T0 = Date.parse("2026-11-20T10:00:00Z");
export const CAPITAL = 100_000;
export const LIMITS = RiskLimits.parse({
	allocatedCapital: CAPITAL,
	// Wide loss limits so the cases below reach the exposure and order caps first.
	dailyLossPct: 0.01,
	drawdownPct: 0.03,
	cumulativeLossPct: 0.05,
	instruments: { BTCUSDT: { maxQuantity: 0.1 }, ETHUSDT: { maxQuantity: 2 } },
});

export class MemoryStore<T> implements StatePort<T> {
	value: T | null = null;
	unreadable = false;
	async load() {
		if (this.unreadable) {
			throw new Error("corrupt");
		}
		return this.value === null
			? null
			: (JSON.parse(JSON.stringify(this.value)) as T);
	}
	async save(state: T) {
		this.value = JSON.parse(JSON.stringify(state)) as T;
	}
}

/** Mutable inputs of the service under test, reset before each test. */
export const world = {
	clock: T0,
	admissible: true,
	barMs: undefined as number | undefined,
	/** The market the service reads: price per symbol, observed now unless `marketAt` freezes the feed. */
	market: {} as Record<string, number>,
	marketAt: null as number | null,
	feedDown: false,
};
let seq = 0;
export const intent = (over: Partial<Intent> = {}): Intent => ({
	decisionId: `d${++seq}`,
	symbol: "BTCUSDT",
	side: "buy",
	quantity: 0.05,
	referencePrice: 60_000,
	referenceAt: world.clock,
	model: { symbol: "BTCUSDT", version: "v1" },
	allowRepeat: true,
	...over,
});

export function build(
	over: Partial<RiskExecutionDeps> & { broker?: BrokerPort } = {}
) {
	const ledger = new MemoryStore<never>();
	const store = new MemoryStore<RiskState>();
	store.value = newState((over.limits ?? LIMITS).allocatedCapital, T0); // an installed service: a missing state engages the switch
	const broker =
		over.broker ??
		new RestingBroker(
			new PaperBroker(ledger, CAPITAL, DEFAULT_FEE_BPS, DEFAULT_SLIPPAGE_BPS)
		);
	const events: string[] = [];
	const svc = new RiskExecution({
		limits: LIMITS,
		broker,
		store,
		admission: {
			admission: async () => ({
				admissible: world.admissible,
				barMs: world.barMs,
			}),
		},
		prices: {
			latest: async (symbols, readBarMs) => {
				if (world.feedDown) {
					throw new Error("ECONNREFUSED");
				}
				return Object.fromEntries(
					symbols
						.filter((sym) => world.market[sym])
						// Like the scraper adapter: no bar, no candle older than `haltAgeMs`.
						.filter(
							() =>
								readBarMs ||
								world.clock - (world.marketAt ?? world.clock) <=
									LIMITS.haltAgeMs
						)
						.map((sym) => [
							sym,
							{ price: world.market[sym], at: world.marketAt ?? world.clock },
						])
				);
			},
		},
		mode: "paper",
		ownerActor: "op-owner",
		now: () => world.clock,
		emit: (e, f) => events.push(`${e}:${f.reason ?? f.status ?? ""}`),
		...over,
	});
	return {
		svc,
		store,
		broker,
		ledger,
		events,
		submit: (i?: Partial<Intent>) => svc.submitIntent(intent(i)),
		state: () => store.value as RiskState,
		global: () => svc.status().killSwitch.global,
	};
}

export async function started(over?: Parameters<typeof build>[0]) {
	const ctx = build(over);
	await ctx.svc.start();
	return ctx;
}

/** A caller with the SVID of `service`. */
export const caller = (service: string) =>
	({ callerService: service }) as never;
/** Through the gateway: its SVID and the API key name in x-actor. */
export const viaGateway = (actor?: string) =>
	({
		...(caller("api-gateway") as object),
		headers: actor ? { "x-actor": actor } : {},
	}) as never;
/** The validated input of a route handler. */
export const input = (body?: unknown, params?: unknown) =>
	({ body, params, query: undefined }) as never;

export const GLOBAL: KillTarget = { scope: "global" };
export const symbolTarget = (symbol: string): KillTarget => ({
	scope: "symbol",
	symbol,
});

export const eth = (over: Partial<Intent> = {}) =>
	intent({
		symbol: "ETHUSDT",
		quantity: 1,
		referencePrice: 3_000,
		model: { symbol: "ETHUSDT", version: "v1" },
		...over,
	});

export const paper = (capital = CAPITAL) =>
	new PaperBroker(
		new MemoryStore<never>(),
		capital,
		DEFAULT_FEE_BPS,
		DEFAULT_SLIPPAGE_BPS
	);

/** `inner`, except the calls a test replaces. */
export const brokerOver = (
	over: Partial<BrokerPort>,
	inner: BrokerPort = paper()
): BrokerPort => ({
	submit: (o) => inner.submit(o),
	query: (id) => inner.query(id),
	cancel: (id) => inner.cancel(id),
	account: () => inner.account(),
	haltedSymbols: async () => [],
	...over,
});

export const rejectingBroker = brokerOver({
	submit: async (o) => ({
		clientOrderId: o.clientOrderId,
		status: "rejected",
		filledQty: 0,
		quoteQty: 0,
		fee: 0,
	}),
});

/** An order as found in a saved state. */
export const storedOrder = (id: string, over: Partial<Order> = {}): Order => ({
	clientOrderId: id,
	decisionId: id,
	symbol: "BTCUSDT",
	side: "buy",
	quantity: 0.05,
	referencePrice: 60_000,
	status: "accepted",
	filledQty: 0,
	quoteQty: 0,
	fee: 0,
	createdAt: world.clock,
	mode: "paper",
	...over,
});

/** `preTradeReject` at T0 with everything else passing. */
export const verdict = (
	over: Partial<Intent>,
	state: RiskState = newState(CAPITAL, T0),
	price = 60_000,
	limits = LIMITS
) =>
	preTradeReject({
		intent: intent({ allowRepeat: false, ...over }),
		limits,
		state,
		now: T0,
		admissible: true,
		reconciled: true,
		halted: [],
		price: { price, at: T0 },
	});

beforeEach(() => {
	world.clock = T0;
	world.admissible = true;
	world.barMs = undefined;
	seq = 0;
	world.market = { BTCUSDT: 60_000, ETHUSDT: 3_000 };
	world.marketAt = null;
	world.feedDown = false;
});
