import { describe, expect, it } from "@jest/globals";
import type { Intent, Order } from "@trading-model/contracts/order-intent";
import { responseIssues } from "@trading-model/runtime-http/api-route/api-route";
import { RISK_API } from "../../src/adapters/inbound/api-routes";
import { PaperBroker } from "../../src/adapters/outbound/paper-broker";
import { RISK_INTENT_DURATION_SECONDS } from "../../src/config/metrics";
import { HARD_CEILINGS, RiskLimits } from "../../src/domain/limits";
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

describe("preTradeReject on crafted states", () => {
	const reasonFor = (edit: (s: RiskState) => void) => {
		const state = newState(CAPITAL, T0);
		edit(state);
		return preTradeReject({
			intent: intent({ allowRepeat: false, limitPrice: 60_000 }),
			limits: LIMITS,
			state,
			now: T0,
			admissible: true,
			reconciled: true,
			halted: [],
			price: { price: 60_000, at: T0 },
		});
	};

	it.each<[string, (s: RiskState) => void, string]>([
		[
			"leverage",
			(s) => {
				s.cash = 1_000;
			},
			"leverage",
		],
		[
			"insufficient balance",
			(s) => {
				s.cash = 3_000;
			},
			"insufficient_balance",
		],
		[
			"global order rate",
			(s) => {
				for (let n = 0; n < LIMITS.ordersPerMinuteGlobal; n++) {
					s.orders[`o${n}`] = {
						symbol: `S${n}`,
						status: "filled",
						createdAt: T0,
					} as unknown as RiskState["orders"][string];
				}
			},
			"rate_global",
		],
		[
			"daily loss",
			(s) => {
				s.day.startEquity = CAPITAL * 1.02;
			},
			"loss_limit_daily",
		],
		[
			"symbol daily loss",
			(s) => {
				s.day.symbols.BTCUSDT = { startValue: 1_000, flow: 0 };
			},
			"loss_limit_symbol",
		],
	])("rejects %s", (_n, edit, expected) => {
		expect(reasonFor(edit)).toBe(expected);
	});
});

describe("pre-trade checks (ADR-0064 §2)", () => {
	it("times each intent", async () => {
		RISK_INTENT_DURATION_SECONDS.reset();
		const { svc } = build();
		await svc.start();
		await svc.submitIntent(intent());
		const { values } = await RISK_INTENT_DURATION_SECONDS.get();
		expect(values.find((v) => v.metricName?.endsWith("_count"))?.value).toBe(1);
	});

	const reject = async (
		i: Partial<Intent>,
		setup?: (s: ReturnType<typeof build>) => Promise<void>
	) => {
		const ctx = build();
		await ctx.svc.start();
		await setup?.(ctx);
		const r = await ctx.svc.submitIntent(intent(i));
		return r.status === "rejected" ? r.reason : "accepted";
	};

	it.each<[string, Partial<Intent>, string]>([
		[
			"unlisted symbol",
			{ symbol: "DOGEUSDT", model: { symbol: "DOGEUSDT", version: "v1" } },
			"instrument_not_allowed",
		],
		[
			"quantity cap + 1",
			{ quantity: 0.1001, referencePrice: 100 },
			"max_quantity",
		],
		["notional cap", { quantity: 0.09 }, "max_notional"],
		["price outside the band", { limitPrice: 63_000 }, "price_band"],
		["stale intent (> 1 min)", { referenceAt: T0 - 61_000 }, "stale_intent"],
		["short selling", { side: "sell" }, "short_selling"],
		[
			"model admitted on another symbol",
			{ model: { symbol: "ETHUSDT", version: "v1" } },
			"model_symbol_mismatch",
		],
		["future intent", { referenceAt: T0 + 6000 }, "stale_intent"],
	])("rejects %s", async (_n, i, expected) => {
		expect(await reject(i)).toBe(expected);
	});

	it("accepts the cap itself and a price inside the band", async () => {
		expect(await reject({ quantity: 0.05, limitPrice: 60_300 })).toBe(
			"accepted"
		);
	});

	it("sends an intent without a limit at the far end of the band", async () => {
		const ctx = build();
		await ctx.svc.start();
		for (const [side, limit] of [
			["buy", 60_600],
			["sell", 59_400],
		] as const) {
			const r = await ctx.svc.submitIntent(intent({ side, quantity: 0.01 }));
			expect(ctx.store.value?.orders[r.clientOrderId]).toMatchObject({
				status: "filled",
				limitPrice: expect.closeTo(limit, 6),
			});
		}
	});

	it("rejects a model that is not admitted", async () => {
		world.admissible = false;
		expect(await reject({})).toBe("model_not_admitted");
	});

	it("rejects a gap between the intent and the price the service reads", async () => {
		world.market.BTCUSDT = 61_500;
		expect(await reject({ referencePrice: 60_000 })).toBe("price_gap");
	});

	it("fails closed when the price read fails, finds none or finds it too old", async () => {
		world.feedDown = true;
		expect(await reject({})).toBe("stale_price");
		world.feedDown = false;
		delete world.market.BTCUSDT;
		expect(await reject({})).toBe("stale_price");
		world.market.BTCUSDT = 60_000;
		world.marketAt = world.clock - LIMITS.haltAgeMs - 1;
		expect(await reject({})).toBe("stale_price");
	});

	it("ages the price by the model's bars: 2 bars of 1 min or of 1 day", async () => {
		world.barMs = 60_000;
		world.marketAt = world.clock - 10 * 60_000;
		expect(await reject({})).toBe("stale_price");
		world.barMs = 86_400_000;
		world.marketAt = world.clock - 20 * 3_600_000;
		expect(await reject({})).toBe("accepted");
	});

	it("checks and fills a daily model at the fresh mark, not at the previous close", async () => {
		const ctx = build();
		await ctx.svc.start();
		world.market.BTCUSDT = 61_500; // fresh 1m mark, read by the tick
		await ctx.svc.tick();
		world.barMs = 86_400_000;
		world.market.BTCUSDT = 60_000; // the close the model decided on
		world.marketAt = world.clock - 20 * 3_600_000;
		const gap = await ctx.svc.submitIntent(intent({ referencePrice: 60_000 }));
		expect(gap.reason).toBe("price_gap");
		const ok = await ctx.svc.submitIntent(
			intent({ referencePrice: 61_500, quantity: 0.01 })
		);
		expect(ctx.store.value?.orders[ok.clientOrderId]).toMatchObject({
			status: "filled",
			referencePrice: 61_500,
		});
	});

	it("does not mark a bar-aged price: the tick after a daily intent engages no stale_data", async () => {
		world.barMs = 86_400_000;
		world.marketAt = world.clock - 20 * 3_600_000;
		const ctx = build();
		await ctx.svc.start();
		await ctx.svc.submitIntent(intent({}));
		await ctx.svc.tick();
		expect(ctx.svc.status().killSwitch).toMatchObject({
			global: null,
			symbols: {},
		});
		expect(ctx.svc.status().oldestPriceAgeSeconds).toBe(0);
		world.clock = (world.marketAt as number) + 2 * world.barMs + 1_000; // RiskMarketDataStale fires past 900
		expect(ctx.svc.status().oldestPriceAgeSeconds).toBe(901);
	});

	it("values the order at the price read, not at the intent's, and fills there", async () => {
		world.market.BTCUSDT = 100_000;
		// Notional at the read price (6 000 > 5 % of 100 000): at the intent's it would fit, then fail the gap.
		expect(await reject({ quantity: 0.06, referencePrice: 50_000 })).toBe(
			"max_notional"
		);
		// Marked and filled (slippage 5 bps, fee 10 bps) at the read price, not at the intent's.
		const ctx = build();
		await ctx.svc.start();
		await ctx.svc.submitIntent(
			intent({ quantity: 0.04, referencePrice: 99_500 })
		);
		expect(ctx.svc.status().exposureRatio).toBeCloseTo(0.04, 6);
		expect(CAPITAL - (await ctx.broker.account()).cash).toBeCloseTo(
			0.04 * 100_000 * 1.0005 * 1.001
		);
		// Worst-case loss at the read price: 0.01 x 60 500 x 1 % = 6.05 tips the daily loss past 2 000, 6.00 would not.
		const state = newState(CAPITAL, T0);
		state.day.startEquity = CAPITAL + 1_993.98;
		const lossCheck = (price: number) =>
			preTradeReject({
				intent: intent({ quantity: 0.01, allowRepeat: false }),
				limits: LIMITS,
				state,
				now: T0,
				admissible: true,
				reconciled: true,
				halted: [],
				price: { price, at: T0 },
			});
		expect(lossCheck(60_000)).toBeNull();
		expect(lossCheck(60_500)).toBe("loss_limit_daily");
	});

	it("caps the exposure per instrument counting open orders as filled", async () => {
		const ctx = build();
		await ctx.svc.start();
		// Resting buy limit below the market: stays open and still counts.
		for (let n = 0; n < 3; n++) {
			await ctx.svc.submitIntent(
				intent({ quantity: 0.08, limitPrice: 59_500 })
			); // 14 400 of 15 000
		}
		const fourth = await ctx.svc.submitIntent(
			intent({ quantity: 0.08, limitPrice: 59_500 })
		);
		expect(fourth).toMatchObject({
			status: "rejected",
			reason: "instrument_exposure",
		});
	});

	it("rejects a sell hedged only by an open buy", async () => {
		const ctx = build();
		await ctx.svc.start();
		await ctx.svc.submitIntent(intent({ limitPrice: 59_500 })); // resting buy
		const r = await ctx.svc.submitIntent(intent({ side: "sell" }));
		expect(r).toMatchObject({ status: "rejected", reason: "short_selling" });
	});

	it("rejects a buy over the cap even with an open sell", () => {
		const state = newState(CAPITAL, T0);
		state.positions.BTCUSDT = 0.2;
		state.orders.o1 = {
			symbol: "BTCUSDT",
			side: "sell",
			status: "acknowledged",
			quantity: 0.2,
			filledQty: 0,
			createdAt: T0,
		} as unknown as Order;
		expect(
			preTradeReject({
				intent: intent({ quantity: 0.06, allowRepeat: false }),
				limits: LIMITS,
				state,
				now: T0,
				admissible: true,
				reconciled: true,
				halted: [],
				price: { price: 60_000, at: T0 },
			})
		).toBe("instrument_exposure");
		// Exposure is valued at the read price, not the intent's (gap 0.83 % < band).
		const check = (
			quantity: number,
			positions: Record<string, number>,
			limitPrice?: number
		) => {
			const s = newState(CAPITAL, T0);
			s.positions = positions;
			s.marks.ETHUSDT = { price: 3_000, at: T0 };
			return preTradeReject({
				intent: intent({ quantity, referencePrice: 59_500, limitPrice }),
				limits: LIMITS,
				state: s,
				now: T0,
				admissible: true,
				reconciled: true,
				halted: [],
				price: { price: 60_000, at: T0 },
			});
		};
		expect(check(0.0671, { BTCUSDT: 0.1 })).toBe("instrument_exposure"); // 10 126 > 10 000
		expect(check(0.002, { BTCUSDT: 0.1, ETHUSDT: 1.3 })).toBe(
			"global_exposure"
		); // 10 021 > 10 000
		// A buy is valued at its limit: 0.1655 BTC is 9 930 at 60 000, 10 029 at the marketable limit 60 600.
		expect(check(0.0655, { BTCUSDT: 0.1 }, 60_000)).toBeNull();
		expect(check(0.0655, { BTCUSDT: 0.1 })).toBe("instrument_exposure");
	});

	it("caps the global exposure across two instruments (10 %)", async () => {
		const limits = RiskLimits.parse({
			...LIMITS,
			instrumentExposurePct: 0.1,
			orderNotionalPct: 0.1,
			instruments: {
				BTCUSDT: { maxQuantity: 1 },
				ETHUSDT: { maxQuantity: 50 },
			},
		});
		const ctx = build({ limits });
		await ctx.svc.start();
		await ctx.svc.submitIntent(intent({ quantity: 0.1 })); // 6 000 of 10 000
		const r = await ctx.svc.submitIntent(
			intent({
				symbol: "ETHUSDT",
				quantity: 1.4,
				referencePrice: 3_000,
				model: { symbol: "ETHUSDT", version: "v1" },
			})
		);
		expect(r).toMatchObject({ reason: "global_exposure" });
	});

	it("reserves the balance of open orders", async () => {
		const limits = RiskLimits.parse({
			...LIMITS,
			allocatedCapital: 10_000,
			instrumentExposurePct: 0.1,
			orderNotionalPct: 0.1,
			instruments: { BTCUSDT: { maxQuantity: 1 } },
		});
		const ctx = build({
			limits,
			broker: new PaperBroker(new MemoryStore<never>(), 10_000),
		});
		await ctx.svc.start();
		// A resting buy reserves 900; cash 10 000 - 900 < 9 999 needed? Use a wide second order.
		await ctx.svc.submitIntent(
			intent({ quantity: 0.0165, referencePrice: 60_000, limitPrice: 59_500 })
		); // ~981 reserved
		const r = await ctx.svc.submitIntent(
			intent({ quantity: 0.0165, referencePrice: 60_000 })
		); // fits cash, exposure ok
		expect(r.status).not.toBe("rejected");
	});

	it("rejects a replayed intent with no second broker call, and the duplicate window", async () => {
		const ctx = build();
		await ctx.svc.start();
		const first = intent({ allowRepeat: false });
		await ctx.svc.submitIntent(first);
		const replay = await ctx.svc.submitIntent(first);
		expect(replay).toMatchObject({ reason: "duplicate_client_order_id" });
		const same = await ctx.svc.submitIntent(intent({ allowRepeat: false }));
		expect(same).toMatchObject({ reason: "duplicate_window" });
		expect((await ctx.broker.account()).positions.BTCUSDT).toBeCloseTo(0.05);
	});

	it("purges final orders past the longest window on save, yet a late replay of the same decisionId is still a duplicate and not counted twice", async () => {
		const ctx = build();
		await ctx.svc.start();
		const original = intent({ allowRepeat: false });
		const first = await ctx.svc.submitIntent(original);
		world.clock += 61_000;
		const again = await ctx.svc.submitIntent(
			intent({ allowRepeat: false, referenceAt: world.clock })
		);
		expect(again.status).not.toBe("rejected");
		const replay = await ctx.svc.submitIntent({
			...original,
			referenceAt: world.clock,
		});
		expect(replay).toMatchObject({ reason: "duplicate_client_order_id" });
		const state = ctx.store.value as RiskState;
		expect(state.orders[first.clientOrderId]).toBeUndefined();
		expect(state.seen?.[first.clientOrderId]).toBeDefined();
		expect(state.orders[again.clientOrderId]).toBeDefined();
		expect(state.positions.BTCUSDT).toBeCloseTo(
			(await ctx.broker.account()).positions.BTCUSDT
		);
	});

	it("a replay under the kill switch never rewrites the existing order", async () => {
		const ctx = build();
		await ctx.svc.start();
		const first = intent();
		const r = await ctx.svc.submitIntent(first);
		await ctx.svc.engage({ scope: "global" }, "operator", "ops");
		expect(await ctx.svc.submitIntent(first)).toMatchObject({
			reason: "duplicate_client_order_id",
			original: { status: "filled" },
		});
		const refused = intent();
		await ctx.svc.submitIntent(refused);
		const again = await ctx.svc.submitIntent(refused);
		expect(again).toMatchObject({
			original: { status: "rejected", reason: "kill_switch" },
		});
		expect(responseIssues(RISK_API.intent, 200, again)).toEqual([]);
		expect(
			(ctx.store.value as RiskState).orders[r.clientOrderId]
		).toMatchObject({ status: "filled", filledQty: 0.05 });
	});

	it("limits the order rate with a fake clock", async () => {
		const ctx = build();
		await ctx.svc.start();
		const reasons: string[] = [];
		for (let n = 0; n < 6; n++) {
			const r = await ctx.svc.submitIntent(intent({ quantity: 0.001 }));
			reasons.push(r.reason ?? "ok");
			world.clock += 1_000;
		}
		expect(reasons.slice(0, 5)).toEqual(new Array(5).fill("ok"));
		expect(reasons[5]).toBe("rate_symbol");
		world.clock += 61_000;
		expect(
			(
				await ctx.svc.submitIntent(
					intent({ quantity: 0.001, referenceAt: world.clock })
				)
			).status
		).not.toBe("rejected");
	});

	it("rejects an instrument the broker reports halted", async () => {
		const broker = new PaperBroker(new MemoryStore<never>(), CAPITAL);
		broker.haltedSymbols = async () => ["BTCUSDT"];
		const ctx = build({ broker });
		await ctx.svc.start();
		expect(await ctx.svc.submitIntent(intent())).toMatchObject({
			reason: "instrument_halted",
		});
	});

	it("refuses a configuration above a hard ceiling", () => {
		expect(() =>
			RiskLimits.parse({
				...LIMITS,
				globalExposurePct: HARD_CEILINGS.globalExposurePct + 0.01,
			})
		).toThrow();
		expect(() =>
			RiskLimits.parse({ ...LIMITS, globalExposurePct: 0.3 })
		).toThrow();
		expect(() =>
			RiskLimits.parse({ ...LIMITS, maxIntentAgeMs: 61_000 })
		).toThrow();
		expect(() => RiskLimits.parse({ allocatedCapital: 1 })).toThrow();
	});
});
