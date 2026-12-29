import { describe, expect, it, jest } from "@jest/globals";
import { RearmRefusedError } from "../../src/application/risk-execution";
import type { KillTarget } from "../../src/domain/accounting";
import { RiskLimits } from "../../src/domain/limits";
import { equity, newState } from "../../src/domain/state";
import { RestingBroker } from "../resting-broker";
import {
	brokerOver,
	build,
	eth,
	GLOBAL,
	intent,
	LIMITS,
	paper,
	rejectingBroker,
	started,
	symbolTarget,
	T0,
	world,
} from "../risk-fixture";

describe("kill switch and limits (ADR-0064 §5, policy §3-§4)", () => {
	it.each<KillTarget>([GLOBAL, symbolTarget("ETHUSDT")])(
		"under the %o switch only an operator sell within the position passes, every other check applies (policy §4.1)",
		async (target) => {
			const emitted: Record<string, unknown>[] = [];
			const ctx = await started({
				emit: (e, f) => e === "order.transition" && emitted.push(f),
			});
			expect((await ctx.svc.submitIntent(eth())).status).toBe("filled");
			// The decisionId no longer carries the version: the audited event does.
			expect(emitted[0]).toMatchObject({ modelVersion: "v1" });
			await ctx.svc.engage(target, "incident", "ops");
			for (const side of ["buy", "sell"] as const) {
				expect(
					(await ctx.svc.submitIntent(eth({ side, quantity: 0.5 }))).reason
				).toBe("kill_switch");
			}
			const reduce = async (quantity: number, limitPrice?: number) => {
				const r = await ctx.svc.reduce("ETHUSDT", quantity, "ops", limitPrice);
				return r.reason ?? r.status;
			};
			expect(await reduce(1.5)).toBe("short_selling");
			expect(await reduce(0.5, 3_300)).toBe("price_band");
			world.marketAt = world.clock - LIMITS.haltAgeMs - 1;
			expect(await reduce(0.5)).toBe("stale_price");
			world.marketAt = null;
			expect(await reduce(0.5)).toBe("filled");
			expect(ctx.svc.status().positions.ETHUSDT).toBeCloseTo(0.5);
			expect(emitted[emitted.length - 1]).toMatchObject({
				status: "filled",
				actor: "ops",
			});
			for (const quantity of [0.01, 0.02, 0.03]) {
				await reduce(quantity);
			}
			expect(await reduce(0.04)).toBe("rate_symbol");
		}
	);

	it("during a reconciliation mismatch an operator reduce is rejected not_reconciled (issue #4525, policy §4.1)", async () => {
		const ctx = await started();
		expect((await ctx.svc.submitIntent(eth())).status).toBe("filled");
		// The broker changes behind the service.
		await ctx.broker.submit({
			clientOrderId: "ghost",
			symbol: "ETHUSDT",
			side: "buy",
			quantity: 1,
			referencePrice: 3_000,
		});
		world.clock += 301_000;
		await ctx.svc.tick();
		expect(ctx.svc.status()).toMatchObject({
			killSwitch: { global: "reconciliation" },
			mismatch: true,
		});
		expect((await ctx.svc.reduce("ETHUSDT", 0.5, "ops")).reason).toBe(
			"not_reconciled"
		);
	});

	it("engages on the daily loss, cancels open orders, survives a restart, re-arms by hand only", async () => {
		const ctx = await started();
		await ctx.submit({ quantity: 0.08 }); // 4 800 notional
		const resting = await ctx.submit({ limitPrice: 59_500, quantity: 0.0001 });
		world.market.BTCUSDT = 30_000; // -2 400 on 0.08 BTC: past 2 % of 100 000
		await ctx.svc.tick();
		world.clock += 1; // a second read confirms the fall
		await ctx.svc.tick();
		expect(ctx.global()).toBe("daily_loss");
		expect(ctx.state().orders[resting.clientOrderId].status).toBe("cancelled");
		const restarted = await started({ store: ctx.store, broker: ctx.broker });
		expect(restarted.global()).toBe("daily_loss");
		expect((await restarted.submit()).reason).toBe("kill_switch");
		world.clock += 86_400_000; // a new UTC day re-arms nothing
		await restarted.svc.tick();
		expect(restarted.global()).toBe("daily_loss");
		await restarted.svc.rearm(GLOBAL, "cause understood", "operator");
		expect(restarted.global()).toBeNull();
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
		const restarted = await started({ store: ctx.store });
		expect(restarted.global()).toBe("audit_outbox_overflow");
	});

	it("an audit event dropped before the state is loaded engages the switch once it is", async () => {
		const ctx = build({
			emit: (event) => event === "limits.loaded" && void ctx.svc.auditLost(),
		});
		await ctx.svc.start();
		await ctx.svc.idle();
		expect(ctx.global()).toBe("audit_outbox_overflow");
		expect(ctx.state().killSwitch.global).toBe("audit_outbox_overflow");
	});

	it("a dropped audit event wins over a re-arm queued before it", async () => {
		const emitted: unknown[] = [];
		const ctx = await started({
			emit: (event, fields) =>
				event === "kill_switch.engaged" && emitted.push(fields),
		});
		// Queued while the switch is off: it runs after `auditLost` set the flag, and clears it.
		const rearm = ctx.svc.rearm(GLOBAL, "reviewed", "ops");
		await Promise.all([rearm, ctx.svc.auditLost()]);
		expect(ctx.global()).toBe("audit_outbox_overflow");
		expect(emitted).toEqual([
			{
				mode: "paper",
				scope: "global",
				symbol: null,
				reason: "audit_outbox_overflow",
				actor: "system",
			},
		]);
	});

	it("drawdown replaces an earlier reason: only the owner re-arms", async () => {
		const ctx = await started();
		await ctx.svc.engage(GLOBAL, "daily_loss", "system");
		await ctx.svc.engage(GLOBAL, "drawdown", "system");
		expect(ctx.global()).toBe("drawdown");
		await expect(ctx.svc.rearm(GLOBAL, "x", "ops")).rejects.toThrow(/owner/);
		await ctx.svc.rearm(GLOBAL, "reviewed", "op-02");
		expect(ctx.global()).toBeNull();
	});

	it("drawdown stop covers a short (ADR-0076 §8)", async () => {
		const ctx = await started({
			limits: RiskLimits.parse({
				...LIMITS,
				drawdownPct: 0.001,
				maxHedgeFraction: 0.1,
				hedgeSymbol: "BTCUSDT",
			}),
		});
		expect((await ctx.submit({ side: "sell" })).status).toBe("filled");
		world.market.BTCUSDT = 63_000; // +3 000 against the 0.05 short: -150
		await ctx.svc.tick();
		world.clock += 1;
		await ctx.svc.tick();
		expect(ctx.global()).toBe("drawdown");
		expect(ctx.svc.status().positions.BTCUSDT).toBeCloseTo(0);
	});

	it("drawdown stop closes each of two held symbols once", async () => {
		const ctx = await started({
			limits: RiskLimits.parse({ ...LIMITS, drawdownPct: 0.005 }),
		});
		await ctx.submit();
		await ctx.svc.submitIntent(eth({ quantity: 0.1 }));
		world.market.BTCUSDT = 48_000;
		await ctx.svc.tick();
		world.clock += 1;
		await ctx.svc.tick();
		expect(ctx.global()).toBe("drawdown");
		const exits = Object.values(ctx.state().orders).filter((o) =>
			o.clientOrderId.startsWith("exit-")
		);
		expect(exits.map((o) => o.symbol).sort()).toEqual(["BTCUSDT", "ETHUSDT"]);
		expect(ctx.svc.status().positions.BTCUSDT).toBeCloseTo(0);
		expect(ctx.svc.status().positions.ETHUSDT).toBeCloseTo(0);
	});

	it("defers the drawdown exit while the mark is stale, then sells at the next fresh one (issue #4711)", async () => {
		const ctx = await started();
		await ctx.submit();
		await ctx.svc.engage(GLOBAL, "drawdown", "system");
		world.feedDown = true;
		world.clock += LIMITS.haltAgeMs + 1;
		await ctx.svc.tick();
		const exits = () =>
			Object.keys(ctx.state().orders).filter((id) => id.startsWith("exit-"));
		expect(exits()).toEqual([]);
		expect(ctx.events).toContain("exit.deferred:");
		world.feedDown = false;
		await ctx.svc.tick();
		expect(exits()).toHaveLength(1);
		expect(ctx.svc.status().positions.BTCUSDT).toBeCloseTo(0);
	});

	it("sends no exit order for a floating-point residue of a position", async () => {
		const ctx = build();
		ctx.state().positions.BTCUSDT = 1e-17;
		await ctx.svc.start();
		await ctx.svc.engage(GLOBAL, "drawdown", "system");
		await ctx.svc.tick();
		expect(Object.keys(ctx.state().orders)).toEqual([]);
	});

	it("an operator reduction covers a short under the kill switch, never past it", async () => {
		const ctx = await started({
			limits: RiskLimits.parse({
				...LIMITS,
				maxHedgeFraction: 0.1,
				hedgeSymbol: "BTCUSDT",
			}),
		});
		await ctx.submit({ side: "sell" });
		await ctx.svc.engage(GLOBAL, "operator", "ops");
		const cover = async (quantity: number) => {
			const r = await ctx.svc.reduce("BTCUSDT", quantity, "ops");
			return r.reason ?? r.status;
		};
		expect(await cover(0.06)).toBe("kill_switch");
		expect(await cover(0.05)).toBe("filled");
		expect(ctx.svc.status().positions.BTCUSDT).toBeCloseTo(0);
	});

	it("drawdown stop engages by itself, cancels open orders, and the owner's re-arm restarts from current equity", async () => {
		const emitted: Record<string, unknown>[] = [];
		const ctx = await started({
			limits: RiskLimits.parse({ ...LIMITS, drawdownPct: 0.005 }),
			emit: (e, f) => e === "kill_switch.rearmed" && emitted.push(f),
		});
		await ctx.submit(); // 0.05 BTC, 3 000 notional
		const resting = await ctx.submit({ limitPrice: 59_500, quantity: 0.0001 });
		world.market.BTCUSDT = 48_000; // -600: past 0.5 %, under the 2 % daily and 1 % symbol limits
		await ctx.svc.tick();
		world.clock += 1; // a second read confirms the fall
		await ctx.svc.tick();
		expect(ctx.global()).toBe("drawdown");
		expect(ctx.svc.status().drawdownRatio).toBeGreaterThanOrEqual(1);
		expect(ctx.state().orders[resting.clientOrderId].status).toBe("cancelled");
		expect(ctx.svc.status().positions.BTCUSDT).toBeCloseTo(0); // sold by the stop itself
		await ctx.svc.rearm(GLOBAL, "strategy reviewed", "op-02");
		const state = ctx.state();
		expect(state.hwm).toBe(equity(state));
		expect(emitted[0]).toMatchObject({ hwm: state.hwm });
		expect(emitted[0].previousHwm).toBeGreaterThan(state.hwm);
		await ctx.svc.rearm(GLOBAL, "again", "op-02"); // not engaged any more
		expect(emitted).toHaveLength(1);
		await ctx.svc.tick();
		expect(ctx.global()).toBeNull();
	});

	it("cumulative loss floor survives an owner re-arm, engages once, and the 365-day loss budget keeps it on", async () => {
		const limits = RiskLimits.parse({
			...LIMITS,
			drawdownPct: 0.0025,
			cumulativeLossPct: 0.0085,
		});
		const ctx = await started({ limits });
		await ctx.submit();
		world.market.BTCUSDT = 48_000; // -600: drawdown only, floor (99 150) not crossed
		await ctx.svc.tick();
		world.clock += 1; // a second read confirms the fall
		await ctx.svc.tick();
		await ctx.svc.rearm(GLOBAL, "reviewed", "op-02");
		await ctx.submit({ referencePrice: 48_000 }); // the stop sold the first position: buy again
		world.market.BTCUSDT = 42_000; // -300 more: drawdown and floor both crossed
		await ctx.svc.tick();
		world.clock += 1; // a second read confirms the fall
		await ctx.svc.tick();
		await ctx.svc.tick();
		const engaged = ctx.events
			.filter((e) => e.startsWith("kill_switch.engaged:"))
			.map((e) => e.split(":")[1]);
		expect(engaged).toEqual(["drawdown", "drawdown", "cumulative_loss"]);
		expect(ctx.svc.status().positions.BTCUSDT).toBeCloseTo(0); // sold by the cumulative_loss stop
		await expect(ctx.svc.rearm(GLOBAL, "reviewed", "op-02")).rejects.toThrow(
			RearmRefusedError
		);
		const lowered = await started({
			limits: RiskLimits.parse({ ...limits, allocatedCapital: 10_000 }),
			store: ctx.store,
		});
		// The 365-day loss budget (policy §3) is still consumed: lowering the capital no longer lifts the stop.
		await expect(
			lowered.svc.rearm(GLOBAL, "capital lowered", "op-02")
		).rejects.toThrow(/365 days/);
	});

	it("audits the loaded limits and a refused re-arm with actor, scope and motive", async () => {
		const emitted: unknown[] = [];
		const ctx = await started({ emit: (e, f) => emitted.push([e, f]) });
		await ctx.svc.engage(GLOBAL, "drawdown", "system");
		await expect(ctx.svc.rearm(GLOBAL, "x", "ops")).rejects.toThrow(
			RearmRefusedError
		);
		expect(emitted).toContainEqual([
			"limits.loaded",
			expect.objectContaining({ limits: RiskLimits.parse(LIMITS) }),
		]);
		expect(emitted).toContainEqual([
			"kill_switch.rearm_refused",
			expect.objectContaining({
				scope: "global",
				actor: "ops",
				refusal: "Only the owner re-arms after the drawdown stop",
			}),
		]);
	});

	it("a re-arm that cannot be saved leaves the switch engaged and emits nothing", async () => {
		const ctx = await started();
		await ctx.svc.engage(GLOBAL, "operator", "ops");
		jest.spyOn(ctx.store, "save").mockRejectedValue(new Error("disk full"));
		await expect(ctx.svc.rearm(GLOBAL, "x", "ops")).rejects.toThrow(
			"disk full"
		);
		expect(ctx.global()).toBe("operator");
		expect(ctx.events.join()).not.toContain("kill_switch.rearmed");
	});

	it("drops an order whose first save fails: no transition, its retry is accepted", async () => {
		const ctx = await started();
		jest.spyOn(ctx.store, "save").mockRejectedValueOnce(new Error("disk full"));
		const decision = { decisionId: "retried" };
		await expect(ctx.submit(decision)).rejects.toThrow("disk full");
		expect(ctx.state().orders).toEqual({});
		await ctx.svc.tick();
		expect(ctx.events.join()).not.toContain("order.transition");
		expect((await ctx.submit(decision)).status).toBe("filled");
		expect(ctx.events).toContain("order.transition:accepted");
	});

	it("audits an operator engage on an engaged switch, not a repeated automatic trigger", async () => {
		const ctx = await started();
		await ctx.svc.engage(GLOBAL, "operator", "ops");
		await ctx.svc.engage(GLOBAL, "again", "ops2");
		world.clock += LIMITS.haltAgeMs + 1;
		world.marketAt = T0;
		await ctx.submit();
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
		expect(ctx.global()).toBe("state_unreadable");
		expect(ctx.svc.isReady()).toBe(false);
		expect((await ctx.submit()).reason).toBe("kill_switch");
		await expect(ctx.svc.rearm(GLOBAL, "x", "op-02")).rejects.toThrow(
			/unreadable/
		);
	});

	it("a state file of the wrong shape counts as unreadable", async () => {
		const ctx = build();
		ctx.store.value = {} as never;
		await ctx.svc.start();
		expect(ctx.global()).toBe("state_unreadable");
		expect(ctx.svc.isReady()).toBe(false);
	});

	it.each(["day", "marks"])(
		"a state file without %s counts as unreadable",
		async (field) => {
			const ctx = build();
			ctx.store.value = {
				...newState(1000, 0),
				[field]: undefined,
			} as never;
			await ctx.svc.start();
			expect(ctx.global()).toBe("state_unreadable");
		}
	);

	it("a state write that never returns fails closed: not ready, no order sent, never written again", async () => {
		const ctx = await started({ limits: { ...LIMITS, submitTimeoutMs: 20 } });
		const sent = jest.spyOn(ctx.broker, "submit");
		const write = jest
			.spyOn(ctx.store, "save")
			.mockReturnValue(new Promise<void>(() => undefined));
		await expect(ctx.submit()).rejects.toThrow("state write timeout");
		expect(ctx.svc.isReady()).toBe(false);
		await expect(ctx.submit()).rejects.toThrow("state write timeout");
		expect(write).toHaveBeenCalledTimes(1);
		expect(sent).not.toHaveBeenCalled();
	});

	it.each([
		["lands", () => Promise.resolve()],
		["fails", () => Promise.reject(new Error("EIO"))],
	])(
		"a stalled state write that %s late lets writes and readiness resume",
		async (_, late) => {
			const ctx = await started({ limits: { ...LIMITS, submitTimeoutMs: 20 } });
			let settle: () => void = () => undefined;
			jest.spyOn(ctx.store, "save").mockReturnValueOnce(
				new Promise<void>((resolve) => {
					settle = resolve;
				}).then(late)
			);
			await expect(ctx.submit()).rejects.toThrow("state write timeout");
			expect(ctx.svc.isReady()).toBe(false);
			settle();
			await new Promise((resolve) => setImmediate(resolve));
			expect(ctx.svc.isReady()).toBe(true);
			expect((await ctx.submit()).status).toBe("filled");
		}
	);

	it("a missing state (install or lost volume) counts as on until an operator re-arms", async () => {
		const ctx = build();
		ctx.store.value = null;
		await ctx.svc.start();
		expect(ctx.global()).toBe("state_missing");
		expect(ctx.events).toContain("kill_switch.engaged:state_missing");
		expect((await ctx.submit()).reason).toBe("kill_switch");
		await ctx.svc.rearm(GLOBAL, "fresh install checked", "ops");
		expect((await ctx.submit()).status).toBe("filled");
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
		const pending = ctx.submit();
		await ctx.svc.engage(GLOBAL, "operator", "ops");
		expect(ctx.global()).toBe("operator");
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
		await svc.engage(symbolTarget("ETHUSDT"), "manual", "op");
		expect(await svc.cancel("rx-none")).toBe("not_found");
		expect(await svc.cancel("__proto__")).toBe("not_found");
		world.clock += 1;
		release?.();
		expect((await pending).reason).toBe("stale_price");
	});

	it("a tick's slow price read does not hold the queue", async () => {
		let release: (() => void) | undefined;
		const { svc, state } = build({
			prices: {
				latest: () =>
					new Promise((resolve) => {
						release = () =>
							resolve({ BTCUSDT: { price: 61_000, at: world.clock } });
					}),
			},
		});
		await svc.start();
		const ticking = svc.tick();
		await svc.idle(); // would never resolve if the read ran inside the queue
		release?.();
		await ticking;
		expect(state().marks.BTCUSDT?.price).toBe(61_000);
	});

	it("a rearm queued before an engage does not clear it", async () => {
		const ctx = await started();
		const rearmed = ctx.svc.rearm(GLOBAL, "ok", "ops");
		await ctx.svc.engage(GLOBAL, "panic", "ops");
		await rearmed;
		expect(ctx.global()).toBe("panic");
		expect(ctx.state().killSwitch.global).toBe("panic");
	});

	it("a broker call that hangs times out instead of holding the queue", async () => {
		const hang = () => new Promise<never>(() => undefined);
		const broker = brokerOver({ haltedSymbols: hang });
		const ctx = await started({
			broker,
			limits: RiskLimits.parse({ ...LIMITS, submitTimeoutMs: 20 }),
		});
		expect((await ctx.submit()).reason).toBe("instrument_halted");
		broker.account = hang;
		world.clock += 300_000; // reconciliation due: account() times out
		await ctx.svc.tick();
		expect(ctx.events).toContain("reconciliation.error:");
	});

	it("a tick still running absorbs the next timer tick", async () => {
		const ctx = await started();
		expect(ctx.svc.tick()).toBe(ctx.svc.tick());
	});

	it("cancellation still works while the switch is on", async () => {
		const ctx = await started();
		const r = await ctx.submit({ limitPrice: 59_500 });
		// Engaging cancels already; a manual cancel afterwards is a no-op on a final order, not an error.
		await ctx.svc.engage(GLOBAL, "operator", "ops");
		expect(await ctx.svc.cancel(r.clientOrderId)).toBe("cancelled");
		expect(await ctx.svc.cancel("nope")).toBe("not_found");
	});

	it("a failed cancel leaves the order cancel_requested and the ticks keep the limits", async () => {
		const inner = new RestingBroker(paper());
		let cancelFails = true;
		const broker = brokerOver(
			{
				cancel: async (id) => {
					if (cancelFails) {
						cancelFails = false;
						throw new Error("ECONNRESET");
					}
					return inner.cancel(id);
				},
			},
			inner
		);
		const ctx = await started({ broker });
		await ctx.submit({ quantity: 0.08 });
		const resting = await ctx.submit({ limitPrice: 59_500, quantity: 0.0001 });
		expect(await ctx.svc.cancel(resting.clientOrderId)).toBe(
			"cancel_requested"
		);
		await ctx.svc.tick(); // the broker still sees it open
		const orders = () => ctx.state().orders;
		expect(orders()[resting.clientOrderId].status).toBe("cancel_requested");
		expect(ctx.events.filter((e) => e.startsWith("broker.error"))).toHaveLength(
			1
		); // the failed cancel only, no illegal transition at each tick
		world.market.BTCUSDT = 30_000;
		await ctx.svc.tick();
		world.clock += 1; // a second read confirms the fall
		await ctx.svc.tick();
		expect(ctx.global()).toBe("daily_loss");
		expect(orders()[resting.clientOrderId].status).toBe("cancelled");
	});

	it("5 broker rejections engage the symbol, 10 the global switch (reject storm)", async () => {
		const ctx = await started({ broker: rejectingBroker });
		for (let n = 0; n < 5; n++) {
			await ctx.submit({ quantity: 0.001 });
			world.clock += 13_000; // keeps the order rate under its cap
		}
		expect(ctx.svc.status().killSwitch.symbols.BTCUSDT).toBe("rejects");
		for (let n = 0; n < 5; n++) {
			await ctx.svc.submitIntent(eth({ quantity: 0.01 }));
			world.clock += 13_000;
		}
		expect(ctx.global()).toBe("rejects");
	});

	it("keeps the recent rejections across a restart, and drops those out of the window", async () => {
		const first = await started({ broker: rejectingBroker });
		for (let n = 0; n < 4; n++) {
			await first.submit({ quantity: 0.001 });
			world.clock += 13_000;
		}
		const restart = async () => {
			const next = build({ broker: rejectingBroker });
			next.store.value = first.store.value;
			await next.svc.start();
			return next;
		};
		const again = await restart();
		await again.submit({ quantity: 0.001 });
		expect(again.svc.status().killSwitch.symbols.BTCUSDT).toBe("rejects");
		world.clock += LIMITS.rejectWindowMs;
		const late = await restart();
		await late.submit({ quantity: 0.001 });
		expect(late.state().failures).toHaveLength(1);
	});
});
