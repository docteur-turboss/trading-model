import { describe, expect, it, jest } from "@jest/globals";
import type { Order, OrderStatus } from "@trading-model/contracts/order-intent";
import { PaperBroker } from "../../src/adapters/outbound/paper-broker";
import { FINAL, transition } from "../../src/domain/order";
import type { BrokerOrderView } from "../../src/domain/ports";
import { newState } from "../../src/domain/state";
import {
	brokerOver,
	build,
	CAPITAL,
	LIMITS,
	MemoryStore,
	paper,
	started,
	storedOrder,
	symbolTarget,
	T0,
	verdict,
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
		const move = (status: OrderStatus, to: OrderStatus) => () =>
			transition({ status, clientOrderId: "x" } as Order, to);
		for (const from of states.filter((s) => FINAL.has(s))) {
			for (const to of states) {
				expect(move(from, to)).toThrow(/Illegal order transition/);
			}
		}
		expect(move("received", "filled")).toThrow();
		expect(move("accepted", "submitted")).not.toThrow();
		expect(move("acknowledged", "broker_rejected")).not.toThrow();
	});

	it("persists the order before the broker sees it, in one write", async () => {
		const ctx = await started();
		const save = jest.spyOn(ctx.store, "save");
		const submit = ctx.broker.submit.bind(ctx.broker);
		let durable: string | undefined;
		ctx.broker.submit = (request) => {
			durable = ctx.store.value?.orders[request.clientOrderId]?.status;
			return submit(request);
		};
		await ctx.submit();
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

	it("a submission only returns once the events of its transitions are flushed to the outbox file", async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let hold = false;
		const ctx = await started({
			flushed: () => (hold ? gate : Promise.resolve()),
		});
		hold = true;
		let done = false;
		const pending = ctx.submit().then(() => {
			done = true;
		});
		await new Promise((resolve) => setImmediate(resolve));
		expect(done).toBe(false);
		release();
		await pending;
		expect(done).toBe(true);
	});

	it("an outbox write that never returns times out: the save completes and the loss is reported", async () => {
		const ctx = await started({
			limits: { ...LIMITS, submitTimeoutMs: 20 },
			flushed: () => new Promise<void>(() => undefined),
		});
		await ctx.submit();
		expect(ctx.events).toContain("audit.flush_error:");
		expect(ctx.svc.isReady()).toBe(true);
	});

	it("crash between accepted and submitted: restart reconciles the broker, then sends one order with the same id", async () => {
		const a = await started();
		const calls: string[] = [];
		const broker = brokerOver(
			{
				submit: (o) => {
					calls.push("submit");
					return a.broker.submit(o);
				},
				account: () => {
					calls.push("account");
					return a.broker.account();
				},
			},
			a.broker
		);
		// The process dies after the durable write of `accepted`.
		a.state().orders = { "rx-crash": storedOrder("rx-crash") };
		await started({ store: a.store, broker });
		expect(calls.slice(0, 2)).toEqual(["account", "submit"]);
		expect((await a.broker.account()).positions.BTCUSDT).toBeCloseTo(0.05);
		expect(Object.keys(a.state().orders)).toEqual(["rx-crash"]);
		expect(a.state().orders["rx-crash"].status).toBe("filled");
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
			// The process dies before the broker records the order.
			a.state().orders = { lost: storedOrder("lost", { status: left, mode }) };
			const b = await started({ store: a.store, broker: a.broker, mode });
			expect(a.state().orders.lost.status).toBe(status);
			expect(b.global()).toBe(killReason);
			expect(b.svc.isReady()).toBe(killReason === null);
		}
	);

	it("a submitted order absent from the live broker goes to unknown and is reconciled right after", async () => {
		const a = build();
		a.state().orders = {
			lost: storedOrder("lost", { status: "submitted", mode: "live" }),
		};
		const account = jest.spyOn(a.broker, "account");
		await started({ store: a.store, broker: a.broker, mode: "live" });
		expect(a.state().orders.lost.status).toBe("cancel_requested");
		expect(account).toHaveBeenCalledTimes(2); // resolve, then the start's own
	});

	it("restart: an accepted order too old or under a switch expires unsent", async () => {
		const a = await started();
		await a.svc.engage(symbolTarget("ETHUSDT"), "operator", "ops");
		a.state().orders = {
			old: storedOrder("old"),
			off: storedOrder("off", {
				symbol: "ETHUSDT",
				createdAt: world.clock + 7_200_000,
			}),
		};
		world.clock += 7_200_000; // 2 h later
		await build({ store: a.store, broker: a.broker }).svc.start();
		const orders = a.state().orders;
		expect([orders.old, orders.off?.status]).toEqual([undefined, "expired"]); // old: expired, then purged
		expect(await a.broker.query("old")).toBeNull();
	});

	it("broker unreachable: the intent ends unknown, none passes until a reconciliation does", async () => {
		const inner = paper();
		let down = false;
		const up = <T>(fn: () => Promise<T>) =>
			down ? Promise.reject(new Error("ECONNREFUSED")) : fn();
		const broker = brokerOver(
			{
				submit: async (o) => {
					const view = await inner.submit(o); // reaches the ledger, the answer is lost
					return up(async () => view);
				},
				query: (id) => up(() => inner.query(id)),
				account: () => up(() => inner.account()),
			},
			inner
		);
		const ctx = await started({ broker });
		down = true;
		expect((await ctx.submit()).status).toBe("unknown");
		expect(ctx.svc.isReady()).toBe(false);
		await ctx.svc.tick();
		expect(ctx.svc.status().mismatch).toBe(false); // unreachable is not a mismatch
		down = false;
		expect((await ctx.submit()).reason).toBe("not_reconciled");
		await ctx.svc.tick();
		expect(ctx.svc.isReady()).toBe(true);
		expect((await ctx.submit()).status).toBe("filled");
	});

	it("a timeout goes to unknown, is never resent, and resumes from the broker's answer", async () => {
		const inner = paper();
		let submits = 0;
		const flaky = brokerOver(
			{
				submit: async (o) => {
					submits++;
					await inner.submit(o); // reaches the exchange...
					throw new Error("timeout"); // ...but the answer is lost
				},
			},
			inner
		);
		const ctx = await started({ broker: flaky });
		const r = await ctx.submit();
		expect(submits).toBe(1);
		expect(r.status).toBe("filled");
		expect(ctx.global()).toBeNull();
	});

	it("sums partial fills from the broker, not from the requested quantity", async () => {
		let view!: BrokerOrderView;
		const broker = brokerOver({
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
		});
		const ctx = await started({ broker });
		await ctx.submit();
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
		const ctx = await started({
			broker: paper(),
		});
		const r = await ctx.submit({ limitPrice: 59_500 });
		expect(await ctx.broker.query(r.clientOrderId)).toMatchObject({
			status: "cancelled",
		});
		expect((await ctx.broker.account()).openOrders).toEqual([]);
		expect(ctx.events.some((e) => e.includes("rejected"))).toBe(false);
	});

	it("the paper broker forgets final orders after 7 days, never open ones", async () => {
		const store = new MemoryStore<any>();
		store.value = {
			cash: 500,
			positions: { BTCUSDT: 1 },
			orders: {
				old: { status: "filled", at: world.clock },
				resting: { status: "open", at: world.clock },
			},
		};
		const broker = new PaperBroker(store, CAPITAL, 0, 0, () => world.clock);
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

	it("the paper broker writes overlapping saves in call order", async () => {
		const written: string[] = [];
		let calls = 0;
		let loads = 0;
		const store = {
			load: async () => {
				if (loads++ === 0) {
					throw new Error("read failed");
				}
				return null;
			},
			save: async (ledger: unknown) => {
				const text = JSON.stringify(ledger);
				// the first save is slow: it would land last without the queue
				await new Promise((r) => setTimeout(r, calls++ === 0 ? 30 : 0));
				written.push(text);
			},
		};
		const broker = new PaperBroker(store, CAPITAL, 0, 0, () => world.clock);
		const buy = (clientOrderId: string) =>
			broker.submit({
				clientOrderId,
				symbol: "ETHUSDT",
				side: "buy",
				quantity: 1,
				referencePrice: 100,
			});
		// a failed first load is not cached
		await expect(broker.account()).rejects.toThrow("read failed");
		await Promise.all([buy("a"), buy("b")]);
		expect(loads).toBe(2);
		expect(written).toHaveLength(2);
		expect(JSON.parse(written[1]).orders).toHaveProperty("b");
		const before = await broker.account();
		// both first calls fill the same ledger
		expect(before.cash).toBeCloseTo(CAPITAL - 200);
		store.save = async () => {
			throw new Error("disk full");
		};
		await expect(buy("c")).rejects.toThrow("disk full");
		const after = await broker.account();
		expect(after.cash).toBeCloseTo(before.cash);
		expect(after.positions.ETHUSDT).toBeCloseTo(before.positions.ETHUSDT);
		expect(await broker.query("c")).toBeNull();
	});

	it("the balance check reserves the simulated slippage", () => {
		const state = newState(CAPITAL, T0);
		state.cash = 1_000; // 999 + 10 bps fee fits; the 5 bps of slippage does not
		const order = { quantity: 0.01665, limitPrice: 60_000 };
		expect(verdict(order, state)).toBe("insufficient_balance");
	});

	it("a resting order expires and a broker rejection is final", async () => {
		const ctx = await started();
		const r = await ctx.submit({ limitPrice: 59_500 });
		expect(r.status).toBe("acknowledged");
		const { openBuy, openSell } = ctx.svc.position("BTCUSDT");
		expect(openBuy).toBe(ctx.state().orders[r.clientOrderId].quantity);
		expect(openSell).toBe(0);
		await ctx.submit();
		const sale = await ctx.submit({ side: "sell", limitPrice: 60_500 });
		expect(ctx.svc.position("BTCUSDT").openSell).toBeCloseTo(
			ctx.state().orders[sale.clientOrderId].quantity
		);
		world.clock += LIMITS.orderTtlMs + 1;
		await ctx.svc.tick();
		expect(ctx.state().orders[r.clientOrderId]).toBeUndefined(); // final, then purged
		expect(ctx.events).toContain("order.transition:cancelled"); // the broker cancelled it, no fill
		expect((await ctx.broker.account()).openOrders).toEqual([]);
	});
});
