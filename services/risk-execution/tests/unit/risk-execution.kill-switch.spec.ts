import { describe, expect, it, jest } from "@jest/globals";
import type { Intent } from "@trading-model/contracts/order-intent";
import { PaperBroker } from "../../src/adapters/outbound/paper-broker";
import { RearmRefusedError } from "../../src/application/risk-execution";
import type { KillTarget } from "../../src/domain/accounting";
import { RiskLimits } from "../../src/domain/limits";
import type { BrokerPort } from "../../src/domain/ports";
import { equity, type RiskState } from "../../src/domain/state";
import { RestingBroker } from "../resting-broker";
import {
	build,
	CAPITAL,
	intent,
	LIMITS,
	MemoryStore,
	T0,
	world,
} from "../risk-fixture";

describe("kill switch and limits (ADR-0064 §5, policy §3-§4)", () => {
	it.each<KillTarget>([
		{ scope: "global" },
		{ scope: "symbol", symbol: "ETHUSDT" },
	])(
		"under the %o switch only an operator sell within the position passes, every other check applies (policy §4.1)",
		async (target) => {
			const emitted: Record<string, unknown>[] = [];
			const ctx = build({
				emit: (e, f) => e === "order.transition" && emitted.push(f),
			});
			await ctx.svc.start();
			const eth = (over: Partial<Intent>) =>
				intent({
					symbol: "ETHUSDT",
					quantity: 1,
					referencePrice: 3_000,
					model: { symbol: "ETHUSDT", version: "v1" },
					...over,
				});
			expect((await ctx.svc.submitIntent(eth({}))).status).toBe("filled");
			// The decisionId no longer carries the version: the audited event does.
			expect(emitted[0]).toMatchObject({ modelVersion: "v1" });
			await ctx.svc.engage(target, "incident", "ops");
			for (const side of ["buy", "sell"] as const) {
				expect(
					await ctx.svc.submitIntent(eth({ side, quantity: 0.5 }))
				).toMatchObject({ reason: "kill_switch" });
			}
			expect(await ctx.svc.reduce("ETHUSDT", 1.5, "ops")).toMatchObject({
				reason: "short_selling",
			});
			expect(await ctx.svc.reduce("ETHUSDT", 0.5, "ops", 3_300)).toMatchObject({
				reason: "price_band",
			});
			world.marketAt = world.clock - LIMITS.haltAgeMs - 1;
			expect(await ctx.svc.reduce("ETHUSDT", 0.5, "ops")).toMatchObject({
				reason: "stale_price",
			});
			world.marketAt = null;
			expect((await ctx.svc.reduce("ETHUSDT", 0.5, "ops")).status).toBe(
				"filled"
			);
			expect(ctx.svc.status().positions.ETHUSDT).toBeCloseTo(0.5);
			expect(emitted[emitted.length - 1]).toMatchObject({
				status: "filled",
				actor: "ops",
			});
			for (const quantity of [0.01, 0.02, 0.03]) {
				await ctx.svc.reduce("ETHUSDT", quantity, "ops");
			}
			expect(await ctx.svc.reduce("ETHUSDT", 0.04, "ops")).toMatchObject({
				reason: "rate_symbol",
			});
		}
	);

	it("engages on the daily loss, cancels open orders, survives a restart, re-arms by hand only", async () => {
		const ctx = build();
		await ctx.svc.start();
		await ctx.svc.submitIntent(intent({ quantity: 0.08 })); // 4 800 notional
		const resting = await ctx.svc.submitIntent(
			intent({ limitPrice: 59_500, quantity: 0.0001 })
		);
		world.market.BTCUSDT = 30_000; // -2 400 on 0.08 BTC: past 2 % of 100 000
		await ctx.svc.tick();
		expect(ctx.svc.status().killSwitch.global).toBe("daily_loss");
		expect(
			(ctx.store.value as RiskState).orders[resting.clientOrderId].status
		).toBe("cancelled");
		const restarted = build({ store: ctx.store, broker: ctx.broker });
		await restarted.svc.start();
		expect(restarted.svc.status().killSwitch.global).toBe("daily_loss");
		expect(await restarted.svc.submitIntent(intent())).toMatchObject({
			reason: "kill_switch",
		});
		world.clock += 86_400_000; // a new UTC day re-arms nothing
		await restarted.svc.tick();
		expect(restarted.svc.status().killSwitch.global).toBe("daily_loss");
		await restarted.svc.rearm(
			{ scope: "global" },
			"cause understood",
			"operator"
		);
		expect(restarted.svc.status().killSwitch.global).toBeNull();
	});

	it("per symbol: the other symbol keeps trading; manual engagement works on both scopes", async () => {
		const ctx = build();
		await ctx.svc.start();
		await ctx.svc.engage(
			{ scope: "symbol", symbol: "BTCUSDT" },
			"operator",
			"ops"
		);
		expect(await ctx.svc.submitIntent(intent())).toMatchObject({
			reason: "kill_switch",
		});
		expect(
			(
				await ctx.svc.submitIntent(
					intent({
						symbol: "ETHUSDT",
						quantity: 1,
						referencePrice: 3_000,
						model: { symbol: "ETHUSDT", version: "v1" },
					})
				)
			).status
		).toBe("filled");
		await ctx.svc.engage({ scope: "global" }, "operator", "ops");
		expect(ctx.svc.status().killSwitch.global).toBe("operator");
	});

	it("a dropped audit event engages the global switch, saved first, without looping", async () => {
		const savedAtPublish: unknown[] = [];
		const ctx = build({
			// Outbox full and bus down: publishing the engagement drops another event.
			emit: (event) => {
				if (event === "kill_switch.engaged") {
					savedAtPublish.push(ctx.store.value?.killSwitch.global);
					void ctx.svc.auditLost();
				}
			},
		});
		await ctx.svc.start();
		await ctx.svc.auditLost();
		await ctx.svc.idle();
		expect(savedAtPublish).toEqual(["audit_outbox_overflow"]);
		const restarted = build();
		restarted.store.value = ctx.store.value;
		await restarted.svc.start();
		expect(restarted.svc.status().killSwitch.global).toBe(
			"audit_outbox_overflow"
		);
	});

	it("a dropped audit event leaves an engaged switch as it is", async () => {
		const ctx = build();
		await ctx.svc.start();
		await ctx.svc.engage({ scope: "global" }, "operator", "ops");
		await ctx.svc.auditLost();
		expect(ctx.svc.status().killSwitch.global).toBe("operator");
	});

	it("drawdown stop: only the owner re-arms", async () => {
		const ctx = build();
		await ctx.svc.start();
		await ctx.svc.engage({ scope: "global" }, "drawdown", "system");
		await expect(
			ctx.svc.rearm({ scope: "global" }, "reviewed", "operator")
		).rejects.toThrow(/owner/);
		await ctx.svc.rearm({ scope: "global" }, "strategy reviewed", "owner");
		expect(ctx.svc.status().killSwitch.global).toBeNull();
	});

	it("drawdown replaces an earlier reason: only the owner re-arms", async () => {
		const ctx = build();
		await ctx.svc.start();
		await ctx.svc.engage({ scope: "global" }, "daily_loss", "system");
		await ctx.svc.engage({ scope: "global" }, "drawdown", "system");
		expect(ctx.svc.status().killSwitch.global).toBe("drawdown");
		await expect(
			ctx.svc.rearm({ scope: "global" }, "x", "ops")
		).rejects.toThrow(/owner/);
		await ctx.svc.rearm({ scope: "global" }, "reviewed", "owner");
		expect(ctx.svc.status().killSwitch.global).toBeNull();
	});

	it("drawdown stop engages by itself, cancels open orders, and the owner's re-arm restarts from current equity", async () => {
		const emitted: Record<string, unknown>[] = [];
		const ctx = build({
			limits: RiskLimits.parse({ ...LIMITS, drawdownPct: 0.005 }),
			emit: (e, f) => e === "kill_switch.rearmed" && emitted.push(f),
		});
		await ctx.svc.start();
		await ctx.svc.submitIntent(intent()); // 0.05 BTC, 3 000 notional
		const resting = await ctx.svc.submitIntent(
			intent({ limitPrice: 59_500, quantity: 0.0001 })
		);
		world.market.BTCUSDT = 48_000; // -600: past 0.5 %, under the 2 % daily and 1 % symbol limits
		await ctx.svc.tick();
		expect(ctx.svc.status().killSwitch.global).toBe("drawdown");
		expect(ctx.svc.status().drawdownRatio).toBeGreaterThanOrEqual(1);
		expect(
			(ctx.store.value as RiskState).orders[resting.clientOrderId].status
		).toBe("cancelled");
		await ctx.svc.rearm({ scope: "global" }, "strategy reviewed", "owner");
		const state = ctx.store.value as RiskState;
		expect(state.hwm).toBe(equity(state));
		expect(emitted[0]).toMatchObject({ hwm: state.hwm });
		expect(emitted[0].previousHwm).toBeGreaterThan(state.hwm);
		await ctx.svc.tick();
		expect(ctx.svc.status().killSwitch.global).toBeNull();
	});

	it("cumulative loss floor survives an owner re-arm, engages once, and only a lower allocated capital lifts it", async () => {
		const limits = RiskLimits.parse({
			...LIMITS,
			drawdownPct: 0.0025,
			cumulativeLossPct: 0.0085,
		});
		const ctx = build({ limits });
		await ctx.svc.start();
		await ctx.svc.submitIntent(intent());
		world.market.BTCUSDT = 48_000; // -600: drawdown only, floor (99 150) not crossed
		await ctx.svc.tick();
		await ctx.svc.rearm({ scope: "global" }, "reviewed", "owner");
		world.market.BTCUSDT = 42_000; // -300 more: drawdown and floor both crossed
		await ctx.svc.tick();
		await ctx.svc.tick();
		const engaged = ctx.events
			.filter((e) => e.startsWith("kill_switch.engaged:"))
			.map((e) => e.split(":")[1]);
		expect(engaged).toEqual(["drawdown", "drawdown", "cumulative_loss"]);
		await expect(
			ctx.svc.rearm({ scope: "global" }, "reviewed", "owner")
		).rejects.toThrow(RearmRefusedError);
		const lowered = build({
			limits: RiskLimits.parse({ ...limits, allocatedCapital: 99_000 }),
			store: ctx.store,
		});
		await lowered.svc.start();
		await lowered.svc.rearm({ scope: "global" }, "capital lowered", "owner");
		expect(lowered.svc.status().killSwitch.global).toBeNull();
	});

	it("a re-arm that cannot be saved leaves the switch engaged and emits nothing", async () => {
		const emitted: string[] = [];
		const ctx = build({ emit: (e) => emitted.push(e) });
		await ctx.svc.start();
		await ctx.svc.engage({ scope: "global" }, "operator", "ops");
		ctx.store.save = async () => {
			throw new Error("disk full");
		};
		await expect(
			ctx.svc.rearm({ scope: "global" }, "x", "ops")
		).rejects.toThrow("disk full");
		expect(ctx.svc.status().killSwitch.global).toBe("operator");
		expect(emitted).not.toContain("kill_switch.rearmed");
	});

	it("emits a transition only once the state holding it is saved", async () => {
		const ctx = build();
		await ctx.svc.start();
		const save = ctx.store.save.bind(ctx.store);
		ctx.store.save = async () => {
			throw new Error("disk full");
		};
		await expect(ctx.svc.submitIntent(intent())).rejects.toThrow("disk full");
		expect(ctx.events.join()).not.toContain("order.transition");
		ctx.store.save = save;
		await ctx.svc.tick();
		expect(ctx.events).toContain("order.transition:accepted");
	});

	it("audits an operator engage on an engaged switch, not a repeated automatic trigger", async () => {
		const ctx = build();
		await ctx.svc.start();
		await ctx.svc.engage({ scope: "global" }, "operator", "ops");
		await ctx.svc.engage({ scope: "global" }, "again", "ops2");
		world.market.BTCUSDT = 60_000;
		world.clock += LIMITS.haltAgeMs + 1;
		world.marketAt = T0;
		await ctx.svc.submitIntent(intent());
		await ctx.svc.tick();
		await ctx.svc.tick();
		expect(
			ctx.events.filter((e) => e.startsWith("kill_switch.engaged:"))
		).toEqual(["kill_switch.engaged:operator", "kill_switch.engaged:again"]);
	});

	it("an unreadable state counts as on and cannot be re-armed", async () => {
		const ctx = build();
		ctx.store.unreadable = true;
		await ctx.svc.start();
		expect(ctx.svc.status().killSwitch.global).toBe("state_unreadable");
		expect(ctx.svc.isReady()).toBe(false);
		expect(await ctx.svc.submitIntent(intent())).toMatchObject({
			reason: "kill_switch",
		});
		await expect(
			ctx.svc.rearm({ scope: "global" }, "x", "owner")
		).rejects.toThrow(/unreadable/);
	});

	it("a state write that never returns fails closed: not ready, no order sent, never written again", async () => {
		const ctx = build({ limits: { ...LIMITS, submitTimeoutMs: 20 } });
		await ctx.svc.start();
		const sent = jest.spyOn(ctx.broker, "submit");
		const write = jest
			.spyOn(ctx.store, "save")
			.mockReturnValue(new Promise<void>(() => undefined));
		await expect(ctx.svc.submitIntent(intent())).rejects.toThrow(
			"state write timeout"
		);
		expect(ctx.svc.isReady()).toBe(false);
		await expect(ctx.svc.submitIntent(intent())).rejects.toThrow(
			"state write timeout"
		);
		expect(write).toHaveBeenCalledTimes(1);
		expect(sent).not.toHaveBeenCalled();
	});

	it("a missing state (install or lost volume) counts as on until an operator re-arms", async () => {
		const ctx = build();
		ctx.store.value = null;
		await ctx.svc.start();
		expect(ctx.svc.status().killSwitch.global).toBe("state_missing");
		expect(ctx.events).toContain("kill_switch.engaged:state_missing");
		expect(await ctx.svc.submitIntent(intent())).toMatchObject({
			reason: "kill_switch",
		});
		await ctx.svc.rearm({ scope: "global" }, "fresh install checked", "ops");
		expect((await ctx.svc.submitIntent(intent())).status).toBe("filled");
	});

	it("engages at once while an admission hangs, and the pending intent is then refused", async () => {
		let release: (ok: boolean) => void = () => undefined;
		const ctx = build({
			admission: {
				admission: () =>
					new Promise<{ admissible: boolean }>((resolve) => {
						release = (ok) => resolve({ admissible: ok });
					}),
			},
		});
		await ctx.svc.start();
		const pending = ctx.svc.submitIntent(intent());
		await ctx.svc.engage({ scope: "global" }, "operator", "ops");
		expect(ctx.svc.status().killSwitch.global).toBe("operator");
		release(true);
		expect(await pending).toMatchObject({ reason: "kill_switch" });
	});

	it("engages and cancels while an intent's price read hangs; its price is aged when checked", async () => {
		let release: (() => void) | undefined;
		const { svc } = build({
			prices: {
				latest: () =>
					new Promise((resolve) => {
						const at = world.clock - LIMITS.haltAgeMs; // fresh when read
						const read = { BTCUSDT: { price: 60_000, at } };
						release = () => resolve(read);
					}),
			},
		});
		await svc.start();
		const pending = svc.submitIntent(intent());
		await svc.engage({ scope: "symbol", symbol: "ETHUSDT" }, "manual", "op");
		expect(await svc.cancel("rx-none")).toBe("not_found");
		world.clock += 1;
		release?.();
		expect((await pending).reason).toBe("stale_price");
	});

	it("a rearm queued before an engage does not clear it", async () => {
		const ctx = build();
		await ctx.svc.start();
		const rearmed = ctx.svc.rearm({ scope: "global" }, "ok", "ops");
		await ctx.svc.engage({ scope: "global" }, "panic", "ops");
		await rearmed;
		expect(ctx.svc.status().killSwitch.global).toBe("panic");
		expect((ctx.store.value as RiskState).killSwitch.global).toBe("panic");
	});

	it("a broker call that hangs times out instead of holding the queue", async () => {
		const inner = new PaperBroker(new MemoryStore<never>(), CAPITAL);
		const hang = () => new Promise<never>(() => undefined);
		const broker: BrokerPort = {
			submit: (o) => inner.submit(o),
			query: (id) => inner.query(id),
			cancel: (id) => inner.cancel(id),
			account: () => inner.account(),
			haltedSymbols: hang,
		};
		const ctx = build({
			broker,
			limits: RiskLimits.parse({ ...LIMITS, submitTimeoutMs: 20 }),
		});
		await ctx.svc.start();
		expect(await ctx.svc.submitIntent(intent())).toMatchObject({
			reason: "instrument_halted",
		});
		broker.account = hang;
		world.clock += 300_000; // reconciliation due: account() times out
		await ctx.svc.tick();
		expect(ctx.events).toContain("reconciliation.error:");
	});

	it("a tick still running absorbs the next timer tick", async () => {
		const ctx = build();
		await ctx.svc.start();
		expect(ctx.svc.tick()).toBe(ctx.svc.tick());
	});

	it("cancellation still works while the switch is on", async () => {
		const ctx = build();
		await ctx.svc.start();
		const r = await ctx.svc.submitIntent(intent({ limitPrice: 59_500 }));
		// Engaging cancels already; a manual cancel afterwards is a no-op on a final order, not an error.
		await ctx.svc.engage({ scope: "global" }, "operator", "ops");
		expect(await ctx.svc.cancel(r.clientOrderId)).toBe("cancelled");
		expect(await ctx.svc.cancel("nope")).toBe("not_found");
	});

	it("a failed cancel leaves the order cancel_requested and the ticks keep the limits", async () => {
		const inner = new RestingBroker(
			new PaperBroker(new MemoryStore<never>(), CAPITAL)
		);
		let cancelFails = true;
		const broker: BrokerPort = {
			submit: (o) => inner.submit(o),
			query: (id) => inner.query(id),
			cancel: async (id) => {
				if (cancelFails) {
					cancelFails = false;
					throw new Error("ECONNRESET");
				}
				return inner.cancel(id);
			},
			account: () => inner.account(),
			haltedSymbols: async () => [],
		};
		const ctx = build({ broker });
		await ctx.svc.start();
		await ctx.svc.submitIntent(intent({ quantity: 0.08 }));
		const resting = await ctx.svc.submitIntent(
			intent({ limitPrice: 59_500, quantity: 0.0001 })
		);
		expect(await ctx.svc.cancel(resting.clientOrderId)).toBe(
			"cancel_requested"
		);
		await ctx.svc.tick(); // the broker still sees it open
		const orders = () => (ctx.store.value as RiskState).orders;
		expect(orders()[resting.clientOrderId].status).toBe("cancel_requested");
		expect(ctx.events.filter((e) => e.startsWith("broker.error"))).toHaveLength(
			1
		); // the failed cancel only, no illegal transition at each tick
		world.market.BTCUSDT = 30_000;
		await ctx.svc.tick();
		expect(ctx.svc.status().killSwitch.global).toBe("daily_loss");
		expect(orders()[resting.clientOrderId].status).toBe("cancelled");
	});

	it("5 broker rejections engage the symbol, 10 the global switch (reject storm)", async () => {
		const broker: BrokerPort = {
			submit: async (o) => ({
				clientOrderId: o.clientOrderId,
				status: "rejected",
				filledQty: 0,
				quoteQty: 0,
				fee: 0,
			}),
			query: async () => null,
			cancel: async () => null,
			account: async () => ({ cash: CAPITAL, positions: {}, openOrders: [] }),
			haltedSymbols: async () => [],
		};
		const ctx = build({ broker });
		await ctx.svc.start();
		for (let n = 0; n < 5; n++) {
			await ctx.svc.submitIntent(intent({ quantity: 0.001 }));
			world.clock += 13_000; // keeps the order rate under its cap
		}
		expect(ctx.svc.status().killSwitch.symbols.BTCUSDT).toBe("rejects");
		for (let n = 0; n < 5; n++) {
			await ctx.svc.submitIntent(
				intent({
					symbol: "ETHUSDT",
					quantity: 0.01,
					referencePrice: 3_000,
					model: { symbol: "ETHUSDT", version: "v1" },
				})
			);
			world.clock += 13_000;
		}
		expect(ctx.svc.status().killSwitch.global).toBe("rejects");
	});

	it("keeps the recent rejections across a restart, and drops those out of the window", async () => {
		const broker: BrokerPort = {
			submit: async (o) => ({
				clientOrderId: o.clientOrderId,
				status: "rejected",
				filledQty: 0,
				quoteQty: 0,
				fee: 0,
			}),
			query: async () => null,
			cancel: async () => null,
			account: async () => ({ cash: CAPITAL, positions: {}, openOrders: [] }),
			haltedSymbols: async () => [],
		};
		const first = build({ broker });
		await first.svc.start();
		for (let n = 0; n < 4; n++) {
			await first.svc.submitIntent(intent({ quantity: 0.001 }));
			world.clock += 13_000;
		}
		const restart = async () => {
			const next = build({ broker });
			next.store.value = first.store.value;
			await next.svc.start();
			return next;
		};
		const again = await restart();
		await again.svc.submitIntent(intent({ quantity: 0.001 }));
		expect(again.svc.status().killSwitch.symbols.BTCUSDT).toBe("rejects");
		world.clock += LIMITS.rejectWindowMs;
		const late = await restart();
		await late.svc.submitIntent(intent({ quantity: 0.001 }));
		expect((late.store.value as RiskState).failures).toHaveLength(1);
	});
});
