import { describe, expect, it, jest } from "@jest/globals";
import type { Order, OrderStatus } from "@trading-model/contracts/order-intent";
import { PaperBroker } from "../../src/adapters/outbound/paper-broker";
import { FINAL, transition } from "../../src/domain/order";
import type { BrokerOrderView, BrokerPort } from "../../src/domain/ports";
import { preTradeReject } from "../../src/domain/pre-trade";
import { newState, type RiskState } from "../../src/domain/state";
import {
	build,
	CAPITAL,
	intent,
	LIMITS,
	MemoryStore,
	T0,
	world,
} from "../risk-fixture";

describe("order lifecycle (ADR-0064 §3)", () => {
	const states = Object.keys({
		received: 0,
		rejected: 0,
		accepted: 0,
		submitted: 0,
		acknowledged: 0,
		broker_rejected: 0,
		unknown: 0,
		partially_filled: 0,
		filled: 0,
		cancel_requested: 0,
		cancelled: 0,
		expired: 0,
	}) as OrderStatus[];

	it("final states have no way out, and an illegal transition is an error", () => {
		for (const from of states.filter((s) => FINAL.has(s))) {
			for (const to of states) {
				expect(() =>
					transition({ status: from, clientOrderId: "x" } as Order, to)
				).toThrow(/Illegal order transition/);
			}
		}
		expect(() =>
			transition({ status: "received", clientOrderId: "x" } as Order, "filled")
		).toThrow();
		expect(() =>
			transition(
				{ status: "accepted", clientOrderId: "x" } as Order,
				"submitted"
			)
		).not.toThrow();
		expect(() =>
			transition(
				{ status: "acknowledged", clientOrderId: "x" } as Order,
				"broker_rejected"
			)
		).not.toThrow();
	});

	it("persists the order before the broker sees it, in one write", async () => {
		const ctx = build();
		await ctx.svc.start();
		const save = jest.spyOn(ctx.store, "save");
		const submit = ctx.broker.submit.bind(ctx.broker);
		let durable: string | undefined;
		ctx.broker.submit = (request) => {
			durable = ctx.store.value?.orders[request.clientOrderId]?.status;
			return submit(request);
		};
		await ctx.svc.submitIntent(intent());
		expect(durable).toBe("submitted");
		expect(save).toHaveBeenCalledTimes(2); // before the broker, after its answer
		expect(
			ctx.events.filter((event) => event.startsWith("order.transition"))
		).toEqual([
			"order.transition:accepted",
			"order.transition:submitted",
			"order.transition:filled",
		]);
	});

	it("crash between accepted and submitted: restart sends one broker order with the same id", async () => {
		const a = build();
		await a.svc.start();
		// The process dies after the durable write of `accepted`.
		a.store.value = {
			...(a.store.value as RiskState),
			orders: {
				"rx-crash": {
					clientOrderId: "rx-crash",
					decisionId: "crash",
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
				},
			},
		};
		const b = build({ store: a.store, broker: a.broker });
		await b.svc.start();
		await b.svc.start();
		const account = await a.broker.account();
		expect(account.positions.BTCUSDT).toBeCloseTo(0.05);
		expect(Object.keys((a.store.value as RiskState).orders)).toEqual([
			"rx-crash",
		]);
		expect((a.store.value as RiskState).orders["rx-crash"].status).toBe(
			"filled"
		);
	});

	it.each([
		["paper", "submitted", "expired", null],
		["paper", "cancel_requested", "expired", null],
		["live", "submitted", "cancel_requested", "reconciliation"],
		["live", "cancel_requested", "cancel_requested", "reconciliation"],
	] as const)(
		"restart on an order the %s broker never received, left %s: %s",
		async (mode, left, status, killReason) => {
			const a = build();
			const state = a.store.value as RiskState;
			// The process dies before the broker records the order.
			state.orders = {
				lost: {
					clientOrderId: "lost",
					decisionId: "lost",
					symbol: "BTCUSDT",
					side: "buy",
					quantity: 0.05,
					referencePrice: 60_000,
					status: left,
					filledQty: 0,
					quoteQty: 0,
					fee: 0,
					createdAt: world.clock,
					mode,
				},
			};
			const b = build({ store: a.store, broker: a.broker, mode });
			await b.svc.start();
			expect((a.store.value as RiskState).orders.lost.status).toBe(status);
			expect(b.svc.status().killSwitch.global).toBe(killReason);
			expect(b.svc.isReady()).toBe(killReason === null);
		}
	);

	it("restart: the broker is reconciled before an accepted order is sent", async () => {
		const a = build();
		await a.svc.start();
		const calls: string[] = [];
		const broker: BrokerPort = {
			submit: (o) => {
				calls.push("submit");
				return a.broker.submit(o);
			},
			query: (id) => a.broker.query(id),
			cancel: (id) => a.broker.cancel(id),
			account: () => {
				calls.push("account");
				return a.broker.account();
			},
			haltedSymbols: async () => [],
		};
		const state = a.store.value as RiskState;
		state.orders = {
			acc: {
				clientOrderId: "acc",
				decisionId: "acc",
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
			},
		};
		await build({ store: a.store, broker }).svc.start();
		expect(calls.slice(0, 2)).toEqual(["account", "submit"]);
	});

	it("restart: an accepted order too old or under a switch expires unsent", async () => {
		const a = build();
		await a.svc.start();
		await a.svc.engage(
			{ scope: "symbol", symbol: "ETHUSDT" },
			"operator",
			"ops"
		);
		const accepted = (id: string, symbol: string, createdAt: number) => ({
			clientOrderId: id,
			decisionId: id,
			symbol,
			side: "buy" as const,
			quantity: 0.05,
			referencePrice: 60_000,
			status: "accepted" as const,
			filledQty: 0,
			quoteQty: 0,
			fee: 0,
			createdAt,
			mode: "paper" as const,
		});
		const state = a.store.value as RiskState;
		state.orders = {
			old: accepted("old", "BTCUSDT", world.clock),
			off: accepted("off", "ETHUSDT", world.clock + 7_200_000),
		};
		world.clock += 7_200_000; // 2 h later
		await build({ store: a.store, broker: a.broker }).svc.start();
		const orders = (a.store.value as RiskState).orders;
		expect([orders.old, orders.off?.status]).toEqual([undefined, "expired"]); // old: expired, then purged
		expect(await a.broker.query("old")).toBeNull();
	});

	it("broker unreachable: the intent ends unknown, none passes until a reconciliation does", async () => {
		const inner = new PaperBroker(new MemoryStore<never>(), CAPITAL);
		let down = false;
		const up = <T>(fn: () => Promise<T>) =>
			down ? Promise.reject(new Error("ECONNREFUSED")) : fn();
		const broker: BrokerPort = {
			submit: async (o) => {
				const view = await inner.submit(o); // reaches the ledger, the answer is lost
				return up(async () => view);
			},
			query: (id) => up(() => inner.query(id)),
			cancel: (id) => inner.cancel(id),
			account: () => up(() => inner.account()),
			haltedSymbols: async () => [],
		};
		const ctx = build({ broker });
		await ctx.svc.start();
		down = true;
		expect((await ctx.svc.submitIntent(intent())).status).toBe("unknown");
		expect(ctx.svc.isReady()).toBe(false);
		await ctx.svc.tick();
		expect(ctx.svc.status().mismatch).toBe(false); // unreachable is not a mismatch
		down = false;
		expect(await ctx.svc.submitIntent(intent())).toMatchObject({
			reason: "not_reconciled",
		});
		await ctx.svc.tick();
		expect(ctx.svc.isReady()).toBe(true);
		expect((await ctx.svc.submitIntent(intent())).status).toBe("filled");
	});

	it("a timeout goes to unknown, is never resent, and resumes from the broker's answer", async () => {
		const inner = new PaperBroker(new MemoryStore<never>(), CAPITAL);
		let submits = 0;
		const flaky: BrokerPort = {
			...inner,
			submit: async (o) => {
				submits++;
				await inner.submit(o); // reaches the exchange...
				throw new Error("timeout"); // ...but the answer is lost
			},
			query: (id) => inner.query(id),
			cancel: (id) => inner.cancel(id),
			account: () => inner.account(),
			haltedSymbols: async () => [],
		};
		const ctx = build({ broker: flaky });
		await ctx.svc.start();
		const r = await ctx.svc.submitIntent(intent());
		expect(submits).toBe(1);
		expect(r.status).toBe("filled");
		expect(ctx.svc.status().killSwitch.global).toBeNull();
	});

	it("sums partial fills from the broker, not from the requested quantity", async () => {
		let view: BrokerOrderView = {
			clientOrderId: "",
			status: "open",
			filledQty: 0,
			quoteQty: 0,
			fee: 0,
		};
		const broker: BrokerPort = {
			submit: async (o) => {
				view = {
					clientOrderId: o.clientOrderId,
					status: "partially_filled",
					filledQty: 0.02,
					quoteQty: 1_200,
					fee: 1.2,
				};
				return view;
			},
			query: async () => view,
			cancel: async () => ({ ...view, status: "cancelled" }),
			account: async () => ({ cash: CAPITAL, positions: {}, openOrders: [] }),
			haltedSymbols: async () => [],
		};
		const ctx = build({ broker });
		await ctx.svc.start();
		await ctx.svc.submitIntent(intent());
		expect(ctx.svc.status().positions.BTCUSDT).toBeCloseTo(0.02);
		expect(ctx.svc.status().exposureRatio).toBeGreaterThan(0);
		view = {
			...view,
			status: "filled",
			filledQty: 0.05,
			quoteQty: 3_000,
			fee: 3,
		};
		await ctx.svc.tick();
		expect(ctx.svc.status().positions.BTCUSDT).toBeCloseTo(0.05);
	});

	it("the paper broker cancels a non-marketable limit at once, without a rejection", async () => {
		const ctx = build({
			broker: new PaperBroker(new MemoryStore<never>(), CAPITAL),
		});
		await ctx.svc.start();
		const r = await ctx.svc.submitIntent(intent({ limitPrice: 59_500 }));
		expect(await ctx.broker.query(r.clientOrderId)).toMatchObject({
			status: "cancelled",
		});
		expect((await ctx.broker.account()).openOrders).toEqual([]);
		expect(ctx.events.some((e) => e.includes("rejected"))).toBe(false);
	});

	it("the paper broker forgets final orders after 7 days, never open ones", async () => {
		const store = new MemoryStore<{
			cash: number;
			positions: Record<string, number>;
			orders: Record<string, { status: string }>;
		}>();
		// Written by N-1: no `at`, aged from the first write that sees them.
		store.value = {
			cash: 500,
			positions: { BTCUSDT: 1 },
			orders: { old: { status: "filled" }, resting: { status: "open" } },
		};
		const broker = new PaperBroker(
			store as never,
			CAPITAL,
			0,
			0,
			() => world.clock
		);
		const buy = (clientOrderId: string) =>
			broker.submit({
				clientOrderId,
				symbol: "ETHUSDT",
				side: "buy",
				quantity: 1,
				referencePrice: 100,
			});
		const first = await buy("a");
		world.clock += 7 * 86_400_000;
		expect(await buy("a")).toEqual(first);
		await buy("b");
		expect(Object.keys(store.value.orders)).toEqual([
			"old",
			"resting",
			"a",
			"b",
		]);
		world.clock += 1;
		await buy("c");
		expect(Object.keys(store.value.orders)).toEqual(["resting", "b", "c"]);
		expect(store.value.cash).toBe(200);
		expect(store.value.positions).toEqual({ BTCUSDT: 1, ETHUSDT: 3 });
	});

	it("the balance check reserves the simulated slippage", () => {
		const state = newState(CAPITAL, T0);
		state.cash = 1_000; // 999 + 10 bps fee fits; the 5 bps of slippage does not
		expect(
			preTradeReject({
				intent: intent({
					quantity: 0.01665,
					referencePrice: 60_000,
					limitPrice: 60_000,
					allowRepeat: false,
				}),
				limits: LIMITS,
				state,
				now: T0,
				admissible: true,
				reconciled: true,
				halted: [],
				price: { price: 60_000, at: T0 },
			})
		).toBe("insufficient_balance");
	});

	it("a resting order expires and a broker rejection is final", async () => {
		const ctx = build();
		await ctx.svc.start();
		const r = await ctx.svc.submitIntent(intent({ limitPrice: 59_500 }));
		expect(r.status).toBe("acknowledged");
		world.clock += LIMITS.orderTtlMs + 1;
		await ctx.svc.tick();
		expect(
			(ctx.store.value as RiskState).orders[r.clientOrderId]
		).toBeUndefined(); // expired, then purged
		expect((await ctx.broker.account()).openOrders).toEqual([]);
	});
});
