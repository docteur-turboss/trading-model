import { describe, expect, it, jest } from "@jest/globals";
import type { Intent } from "@trading-model/contracts/order-intent";
import { responseIssues } from "@trading-model/runtime-http/api-route/api-route";
import { RISK_API } from "../../src/adapters/inbound/api-routes";
import {
	RISK_INTENT_DURATION_SECONDS,
	RISK_MODEL_TEST_DRAWDOWN_RATIO,
} from "../../src/config/metrics";
import { HARD_CEILINGS, RiskLimits } from "../../src/domain/limits";
import { newState, type RiskState } from "../../src/domain/state";
import {
	brokerOver,
	build,
	CAPITAL,
	intent,
	LIMITS,
	started,
	storedOrder,
	T0,
	verdict,
	world,
} from "../risk-fixture";

describe("preTradeReject on crafted states", () => {
	it("rejects the order when the admission read fails (fail closed)", async () => {
		const ctx = await started({
			admission: {
				admission: async () => {
					throw new Error("volume gone");
				},
			},
		});
		expect((await ctx.submit()).status).toBe("rejected");
		expect(ctx.events).toContain("admission.error:");
	});

	it("keeps one test drawdown series per symbol across promoted versions", async () => {
		const ctx = await started({
			admission: {
				admission: async () => ({ admissible: true, testDrawdownRatio: 0.1 }),
			},
		});
		const model = (symbol: string, version: string) => ({
			model: { symbol, version },
		});
		await ctx.submit(model("BTCUSDT", "v1"));
		await ctx.submit(model("ETHUSDT", "v1"));
		await ctx.submit(model("BTCUSDT", "v2"));
		const { values } = await RISK_MODEL_TEST_DRAWDOWN_RATIO.get();
		expect(
			values.map((v) => `${v.labels.symbol}:${v.labels.model_version}`).sort()
		).toEqual(["BTCUSDT:v2", "ETHUSDT:v1"]);
	});

	it.each<[string, (s: RiskState) => unknown, string]>([
		["leverage", (s) => Object.assign(s, { cash: 1_000 }), "leverage"],
		[
			"insufficient balance",
			(s) => Object.assign(s, { cash: 3_000 }),
			"insufficient_balance",
		],
		[
			"insufficient balance once an open buy is reserved",
			// 33 x 3 000 = 99 000 reserved: 1 000 left for 3 004.5
			(s) =>
				Object.assign(s.orders, {
					o1: storedOrder("o1", {
						symbol: "ETHUSDT",
						status: "acknowledged",
						quantity: 33,
						limitPrice: 3_000,
					}),
				}),
			"insufficient_balance",
		],
		[
			"global order rate",
			(s) => {
				for (let n = 0; n < LIMITS.ordersPerMinuteGlobal; n++) {
					s.orders[`o${n}`] = storedOrder(`o${n}`, {
						symbol: `S${n}`,
						status: "filled",
					});
				}
			},
			"rate_global",
		],
		[
			"daily loss",
			(s) => Object.assign(s.day, { startEquity: CAPITAL * 1.02 }),
			"loss_limit_daily",
		],
		[
			"symbol daily loss",
			(s) =>
				Object.assign(s.day.symbols, {
					BTCUSDT: { startValue: 1_000, flow: 0 },
				}),
			"loss_limit_symbol",
		],
	])("rejects %s", (_n, edit, expected) => {
		const state = newState(CAPITAL, T0);
		edit(state);
		expect(verdict({ limitPrice: 60_000 }, state)).toBe(expected);
	});
});

describe("leverage and hedge limits (ADR-0076 §8)", () => {
	const levered = {
		...LIMITS,
		maxLeverage: 2,
		maxHedgeFraction: 0.02,
		hedgeSymbol: "BTCUSDT",
	};
	it.each<[string, number, Partial<Intent>, string | null]>([
		// Equity 2 000: a 3 000 order passes at 2x, is refused at 1 500.
		["within maxLeverage", 2_000, {}, null],
		["beyond maxLeverage", 1_400, {}, "leverage"],
		[
			"a short within maxHedgeFraction",
			CAPITAL,
			{ side: "sell", quantity: 0.02 },
			null,
		],
		["a short beyond maxHedgeFraction", CAPITAL, { side: "sell" }, "max_hedge"],
	])("%s", (_n, cash, over, expected) => {
		const state = Object.assign(newState(CAPITAL, T0), { cash });
		state.day.startEquity = cash;
		expect(
			verdict({ limitPrice: 60_000, ...over }, state, 60_000, levered)
		).toBe(expected);
	});

	it("caps a short by the global exposure", () => {
		const state = newState(CAPITAL, T0);
		state.positions.ETHUSDT = 3;
		state.marks.ETHUSDT = { price: 3_000, at: T0 };
		expect(
			verdict({ side: "sell", quantity: 0.02 }, state, 60_000, levered)
		).toBe("global_exposure");
	});

	it("past the loss limit, passes a full exit despite float rounding, not a short behind an open sell", () => {
		const state = newState(CAPITAL, T0);
		state.day.startEquity = 2 * CAPITAL;
		state.positions.BTCUSDT = 0.0001 + 0.0003;
		const exit = () =>
			verdict({ side: "sell", quantity: 0.0004 }, state, 60_000, levered);
		expect(exit()).toBeNull();
		state.orders.o1 = storedOrder("o1", {
			side: "sell",
			status: "acknowledged",
			quantity: 0.0004,
			createdAt: T0 - 60_000,
		});
		expect(exit()).toBe("loss_limit_daily");
	});
});

describe("pre-trade checks (ADR-0064 §2)", () => {
	it("times each intent", async () => {
		RISK_INTENT_DURATION_SECONDS.reset();
		await (await started()).submit();
		const { values } = await RISK_INTENT_DURATION_SECONDS.get();
		expect(values.find((v) => v.metricName?.endsWith("_count"))?.value).toBe(1);
	});

	const reject = async (i: Partial<Intent>) => {
		const r = await (await started()).submit(i);
		return r.status === "rejected" ? r.reason : "accepted";
	};

	it.each<[string, Partial<Intent>, string]>([
		[
			"an unlisted symbol",
			{ symbol: "DOGEUSDT", model: { symbol: "DOGEUSDT", version: "v1" } },
			"instrument_not_allowed",
		],
		...["constructor", "__proto__"].map(
			(symbol): [string, Partial<Intent>, string] => [
				`the inherited property ${symbol}`,
				{ symbol, model: { symbol, version: "v1" } },
				"instrument_not_allowed",
			]
		),
		["the cap + 1", { quantity: 0.1001, referencePrice: 100 }, "max_quantity"],
		["the notional cap", { quantity: 0.09 }, "max_notional"],
		["a price outside the band", { limitPrice: 63_000 }, "price_band"],
		["an intent of 61 s", { referenceAt: T0 - 61_000 }, "stale_intent"],
		["a future intent", { referenceAt: T0 + 6000 }, "stale_intent"],
		["short selling", { side: "sell" }, "short_selling"],
		[
			"a model admitted on another symbol",
			{ model: { symbol: "ETHUSDT", version: "v1" } },
			"model_symbol_mismatch",
		],
		["nothing at the cap", { quantity: 0.05, limitPrice: 60_300 }, "accepted"],
		[
			"an allocator order on any instrument",
			{ model: { symbol: "allocator.default", version: "v1" } },
			"accepted",
		],
	])("rejects %s", async (_n, i, expected) => {
		expect(await reject(i)).toBe(expected);
	});

	// The service's own price: a gap with the intent, or none, too old for the model's bars (2 bars).
	it.each<[string, Partial<typeof world>, string]>([
		["when not admitted", { admissible: false }, "model_not_admitted"],
		["far from the market", { market: { BTCUSDT: 61_500 } }, "price_gap"],
		["on a failed price read", { feedDown: true }, "stale_price"],
		["with no price", { market: {} }, "stale_price"],
		[
			"on a 15 min price",
			{ marketAt: T0 - LIMITS.haltAgeMs - 1 },
			"stale_price",
		],
		[
			"on 1m bars 10 min old",
			{ barMs: 60e3, marketAt: T0 - 600e3 },
			"stale_price",
		],
		["on 1d bars 20 h old", { barMs: 864e5, marketAt: T0 - 720e5 }, "accepted"],
	])("rejects an intent %s", async (_n, inputs, expected) => {
		Object.assign(world, inputs);
		expect(await reject({})).toBe(expected);
	});

	it("sends an intent without a limit at the far end of the band", async () => {
		const ctx = await started();
		for (const [side, limit] of [
			["buy", 60_600],
			["sell", 59_400],
		] as const) {
			const r = await ctx.submit({ side, quantity: 0.01 });
			expect(ctx.state().orders[r.clientOrderId]).toMatchObject({
				status: "filled",
				limitPrice: expect.closeTo(limit, 6),
			});
		}
	});

	it("checks and fills a daily model at the fresh mark, not at the previous close", async () => {
		const ctx = await started();
		world.market.BTCUSDT = 61_500; // fresh 1m mark, read by the tick
		await ctx.svc.tick();
		world.barMs = 86_400_000;
		world.market.BTCUSDT = 60_000; // the close the model decided on
		world.marketAt = world.clock - 20 * 3_600_000;
		expect((await ctx.submit({ referencePrice: 60_000 })).reason).toBe(
			"price_gap"
		);
		const ok = await ctx.submit({ referencePrice: 61_500, quantity: 0.01 });
		expect(ctx.state().orders[ok.clientOrderId]).toMatchObject({
			status: "filled",
			referencePrice: 61_500,
		});
	});

	it.each([30_000, 90_000])(
		"rejects an intent priced on a held jump to %d until a later read confirms it",
		async (price) => {
			const ctx = await started();
			await ctx.svc.tick(); // marks 60 000
			const submit = jest.spyOn(ctx.broker, "submit");
			const at = (quantity = 0.01) =>
				ctx.submit({ referencePrice: price, quantity });
			world.clock += 1_000;
			world.market.BTCUSDT = price;
			expect((await at()).reason).toBe("price_jump");
			expect((await at(1)).reason).toBe("max_quantity");
			expect(submit).not.toHaveBeenCalled();
			world.clock += 1_000;
			expect((await at()).status).toBe("filled");
		}
	);

	it("does not mark a bar-aged price: the tick after a daily intent engages no stale_data", async () => {
		world.barMs = 86_400_000;
		world.marketAt = world.clock - 20 * 3_600_000;
		const ctx = await started();
		await ctx.submit();
		await ctx.svc.tick();
		expect(ctx.svc.status().killSwitch).toMatchObject({
			global: null,
			symbols: {},
		});
		expect(ctx.svc.status().oldestPriceAgeSeconds).toBe(0);
		world.clock = (world.marketAt as number) + 2 * world.barMs + 1_000; // RiskMarketDataStale fires past 900
		expect(ctx.svc.status().oldestPriceAgeSeconds).toBe(901);
	});

	it("reports the gross exposure: a short does not offset a long", async () => {
		const ctx = build();
		ctx.state().positions = { BTCUSDT: 0.1, ETHUSDT: -2 };
		ctx.state().marks = {
			BTCUSDT: { price: 60_000, at: T0 },
			ETHUSDT: { price: 3_000, at: T0 },
		};
		await ctx.svc.start();
		expect(ctx.svc.status().exposureRatio).toBeCloseTo(0.12, 6);
		expect(ctx.svc.status().equity).toBe(CAPITAL);
	});

	it("values the order at the price read, not at the intent's, and fills there", async () => {
		world.market.BTCUSDT = 100_000;
		// Notional at the read price (6 000 > 5 % of 100 000): at the intent's it would fit, then fail the gap.
		expect(await reject({ quantity: 0.06, referencePrice: 50_000 })).toBe(
			"max_notional"
		);
		// Marked and filled (slippage 5 bps, fee 10 bps) at the read price, not at the intent's.
		const ctx = await started();
		await ctx.submit({ quantity: 0.04, referencePrice: 99_500 });
		expect(ctx.svc.status().exposureRatio).toBeCloseTo(0.04, 6);
		expect(CAPITAL - (await ctx.broker.account()).cash).toBeCloseTo(
			0.04 * 100_000 * 1.0005 * 1.001
		);
		expect((await ctx.broker.account()).fees).toBeCloseTo(
			0.04 * 100_000 * 1.0005 * 0.001
		);
		// Worst-case loss at the read price: 0.01 x 60 500 x 1 % = 6.05 tips the daily loss past 1 000, 6.00 would not.
		const state = newState(CAPITAL, T0);
		state.day.startEquity = CAPITAL + 993.98;
		expect(verdict({ quantity: 0.01 }, state, 60_000)).toBeNull();
		expect(verdict({ quantity: 0.01 }, state, 60_500)).toBe("loss_limit_daily");
	});

	it("caps the exposure per instrument counting open orders as filled", async () => {
		const ctx = await started();
		// Resting buy limit below the market: stays open and still counts.
		const resting = () => ctx.submit({ quantity: 0.08, limitPrice: 59_500 });
		for (let n = 0; n < 3; n++) {
			await resting(); // 14 400 of 15 000
		}
		expect((await resting()).reason).toBe("instrument_exposure");
	});

	it("rejects a sell hedged only by an open buy", async () => {
		const ctx = await started();
		await ctx.submit({ limitPrice: 59_500 }); // resting buy
		expect((await ctx.submit({ side: "sell" })).reason).toBe("short_selling");
	});

	it("rejects a buy over the cap even with an open sell", () => {
		const state = newState(CAPITAL, T0);
		state.positions.BTCUSDT = 0.2;
		state.orders.o1 = storedOrder("o1", {
			side: "sell",
			status: "acknowledged",
			quantity: 0.2,
		});
		expect(verdict({ quantity: 0.06 }, state)).toBe("instrument_exposure");
		// Exposure is valued at the read price, not the intent's (gap 0.83 % < band).
		const check = (
			quantity: number,
			positions: Record<string, number>,
			limitPrice?: number
		) =>
			verdict(
				{ quantity, referencePrice: 59_500, limitPrice },
				{
					...newState(CAPITAL, T0),
					positions,
					marks: { ETHUSDT: { price: 3_000, at: T0 } },
				}
			);
		expect(check(0.0671, { BTCUSDT: 0.1 })).toBe("instrument_exposure"); // 10 126 > 10 000
		expect(check(0.002, { BTCUSDT: 0.1, ETHUSDT: 1.3 })).toBe(
			"global_exposure"
		); // 10 021 > 10 000
		// A buy is valued at its limit: 0.1655 BTC is 9 930 at 60 000, 10 029 at the marketable limit 60 600.
		expect(check(0.0655, { BTCUSDT: 0.1 }, 60_000)).toBeNull();
		expect(check(0.0655, { BTCUSDT: 0.1 })).toBe("instrument_exposure");
	});

	it("lets a sell that lowers the exposure pass caps still exceeded after it (policy §4.1)", () => {
		const over = (positions: Record<string, number>) => ({
			...newState(CAPITAL, T0),
			positions,
			marks: { ETHUSDT: { price: 3_000, at: T0 } },
		});
		// 20 000 of BTC after a rise: 15 200 left, still over the 10 000 cap.
		const btc = over({ BTCUSDT: 1 / 3 });
		expect(verdict({ side: "sell", quantity: 0.08 }, btc)).toBeNull();
		expect(verdict({ quantity: 0.08 }, btc)).toBe("instrument_exposure");
		// 15 000 in total: 12 000 left, still over the global cap.
		expect(
			verdict(
				{ side: "sell", quantity: 0.05 },
				over({ BTCUSDT: 0.1, ETHUSDT: 3 })
			)
		).toBeNull();
	});

	it("rejects a replayed intent with no second broker call, and the duplicate window", async () => {
		const ctx = await started();
		const first = intent({ allowRepeat: false });
		await ctx.svc.submitIntent(first);
		expect(await ctx.svc.submitIntent(first)).toMatchObject({
			reason: "duplicate_client_order_id",
		});
		expect((await ctx.submit({ allowRepeat: false })).reason).toBe(
			"duplicate_window"
		);
		expect((await ctx.broker.account()).positions.BTCUSDT).toBeCloseTo(0.05);
	});

	it("purges final orders past the longest window on save, yet a late replay of the same decisionId is still a duplicate and not counted twice", async () => {
		const ctx = await started();
		const original = intent({ allowRepeat: false });
		const first = await ctx.svc.submitIntent(original);
		world.clock += 61_000;
		const again = await ctx.submit({
			allowRepeat: false,
			referenceAt: world.clock,
		});
		expect(again.status).not.toBe("rejected");
		const replay = await ctx.svc.submitIntent({
			...original,
			referenceAt: world.clock,
		});
		expect(replay).toMatchObject({ reason: "duplicate_client_order_id" });
		const state = ctx.state();
		expect(state.orders[first.clientOrderId]).toBeUndefined();
		expect(state.seen?.[first.clientOrderId]).toBeDefined();
		expect(state.orders[again.clientOrderId]).toBeDefined();
		expect(state.positions.BTCUSDT).toBeCloseTo(
			(await ctx.broker.account()).positions.BTCUSDT
		);
	});

	it("a replay under the kill switch never rewrites the existing order", async () => {
		const ctx = await started();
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
		expect(ctx.state().orders[r.clientOrderId]).toMatchObject({
			status: "filled",
			filledQty: 0.05,
		});
	});

	it("limits the order rate with a fake clock", async () => {
		const ctx = await started();
		const reasons: string[] = [];
		for (let n = 0; n < 6; n++) {
			reasons.push((await ctx.submit({ quantity: 0.001 })).reason ?? "ok");
			world.clock += 1_000;
		}
		expect(reasons).toEqual([...new Array(5).fill("ok"), "rate_symbol"]);
		world.clock += 61_000;
		const later = await ctx.submit({
			quantity: 0.001,
			referenceAt: world.clock,
		});
		expect(later.status).not.toBe("rejected");
	});

	it("rejects an instrument the broker reports halted", async () => {
		const ctx = await started({
			broker: brokerOver({ haltedSymbols: async () => ["BTCUSDT"] }),
		});
		expect((await ctx.submit()).reason).toBe("instrument_halted");
	});

	it("refuses a configuration above a hard ceiling", () => {
		for (const over of [
			{ globalExposurePct: HARD_CEILINGS.globalExposurePct + 0.01 },
			{ maxIntentAgeMs: 61_000 },
			{ priceBandPct: 0.01, slippageBps: 100 },
		]) {
			expect(() => RiskLimits.parse({ ...LIMITS, ...over })).toThrow();
		}
		expect(() =>
			RiskLimits.parse({ ...LIMITS, priceBandPct: 0.01, slippageBps: 10 })
		).not.toThrow();
		expect(() => RiskLimits.parse({ allocatedCapital: 1 })).toThrow();
	});

	it("defaults the loss limits to the policy values (issue #3780)", () => {
		const { instruments } = LIMITS;
		expect(
			RiskLimits.parse({ allocatedCapital: 1, instruments })
		).toMatchObject({
			dailyLossPct: 0.01,
			drawdownPct: 0.03,
			cumulativeLossPct: 0.05,
		});
	});
});
