import { beforeEach } from "@jest/globals";
import type { Intent } from "@trading-model/contracts/order-intent";
import { PaperBroker } from "../src/adapters/outbound/paper-broker";
import {
	RiskExecution,
	type RiskExecutionDeps,
} from "../src/application/risk-execution";
import { RiskLimits } from "../src/domain/limits";
import type { BrokerPort, StatePort } from "../src/domain/ports";
import { newState, type RiskState } from "../src/domain/state";
import { RestingBroker } from "./resting-broker";

export const T0 = Date.parse("2026-11-20T10:00:00Z");
export const CAPITAL = 100_000;
export const LIMITS = RiskLimits.parse({
	allocatedCapital: CAPITAL,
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
		over.broker ?? new RestingBroker(new PaperBroker(ledger, CAPITAL));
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
		ownerActor: "owner",
		now: () => world.clock,
		emit: (e, f) => events.push(`${e}:${f.reason ?? f.status ?? ""}`),
		...over,
	});
	return { svc, store, broker, ledger, events };
}

beforeEach(() => {
	world.clock = T0;
	world.admissible = true;
	world.barMs = undefined;
	seq = 0;
	world.market = { BTCUSDT: 60_000, ETHUSDT: 3_000 };
	world.marketAt = null;
	world.feedDown = false;
});
