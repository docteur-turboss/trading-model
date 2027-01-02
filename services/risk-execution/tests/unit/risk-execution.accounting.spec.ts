import { describe, expect, it } from "@jest/globals";
import type { Order } from "@trading-model/contracts/order-intent";
import {
	applyFill,
	type DailyRow,
	limitBreaches,
	modelPerformance,
	reconciliationDiffs,
	rollDay,
	yearLoss,
} from "../../src/domain/accounting";
import type { BrokerAccount, BrokerOrderView } from "../../src/domain/ports";
import { newState, type RiskState } from "../../src/domain/state";
import {
	CAPITAL,
	eth,
	LIMITS,
	MemoryStore,
	started,
	storedOrder,
	T0,
	world,
} from "../risk-fixture";

describe("accounting effects (ADR-0064 §4-§5)", () => {
	const mark = (s: RiskState, symbol: string, price: number) => {
		s.marks[symbol] = { price, at: T0 };
	};
	const order = (over: Partial<Order>) =>
		storedOrder("o1", { status: "submitted", ...over });
	const fill = (filledQty: number, quoteQty: number, fee: number) =>
		({ filledQty, quoteQty, fee }) as BrokerOrderView;

	it("books a buy then a partial sell, fees included, by delta of the cumulative fills", () => {
		const s = newState(CAPITAL, T0);
		mark(s, "BTCUSDT", 60_000);
		const buy = order({});
		expect(applyFill(s, buy, fill(0.1, 6_000, 6))).toBe(0.1);
		expect(s.cash).toBe(93_994);
		expect(s.positions.BTCUSDT).toBe(0.1);
		expect(s.day.symbols.BTCUSDT).toEqual({ startValue: 0, flow: -6_006 });

		const sell = order({ clientOrderId: "o2", side: "sell" });
		applyFill(s, sell, fill(0.04, 2_600, 2.6));
		expect(applyFill(s, sell, fill(0.06, 3_900, 3.9))).toBeCloseTo(0.02, 12);
		expect(s.cash).toBeCloseTo(97_890.1, 9);
		expect(s.positions.BTCUSDT).toBeCloseTo(0.04, 12);
		expect(s.day.symbols.BTCUSDT.flow).toBeCloseTo(-2_109.9, 9);
		expect(sell).toMatchObject({ filledQty: 0.06, quoteQty: 3_900, fee: 3.9 });

		// A view with no new fill books nothing, not even a day entry.
		expect(applyFill(s, sell, fill(0.06, 3_900, 3.9))).toBe(0);
		const eth = order({ symbol: "ETHUSDT" });
		expect(applyFill(s, eth, fill(0, 0, 0))).toBe(0);
		expect(s.cash).toBeCloseTo(97_890.1, 9);
		expect(s.day.symbols.ETHUSDT).toBeUndefined();
	});

	it("tracks P&L and drawdown per model version, a new version starting over from the inherited position", () => {
		const s = newState(CAPITAL, T0);
		mark(s, "BTCUSDT", 60_000);
		applyFill(s, order({ modelVersion: "v1" }), fill(0.1, 6_000, 6));
		expect(modelPerformance(s)).toEqual([
			{ symbol: "BTCUSDT", version: "v1", pnl: -6, drawdown: 6 },
		]);
		mark(s, "BTCUSDT", 62_000);
		expect(modelPerformance(s)[0]).toMatchObject({ pnl: 194, drawdown: 0 });
		mark(s, "BTCUSDT", 61_000);
		expect(modelPerformance(s)[0]).toMatchObject({ pnl: 94, drawdown: 100 });
		applyFill(
			s,
			order({ clientOrderId: "o2", side: "sell", modelVersion: "v2" }),
			fill(0.1, 6_200, 0)
		);
		expect(s.models?.BTCUSDT.version).toBe("v2");
		expect(s.models?.BTCUSDT.qty).toBeCloseTo(0, 12);
		expect(modelPerformance(s)[0].pnl).toBeCloseTo(100, 9);
	});

	it("keeps the promoted model through operator and kill-switch fills", () => {
		const s = newState(CAPITAL, T0);
		mark(s, "BTCUSDT", 60_000);
		applyFill(s, order({ modelVersion: "v1" }), fill(0.1, 6_000, 6));
		mark(s, "BTCUSDT", 62_000);
		modelPerformance(s);
		for (const [id, modelVersion] of [
			["o2", "operator"],
			["o3", "kill-switch"],
		]) {
			applyFill(
				s,
				order({ clientOrderId: id, side: "sell", modelVersion }),
				fill(0.03, 1_860, 0)
			);
		}
		const [perf] = modelPerformance(s);
		expect(perf.version).toBe("v1");
		expect(perf.pnl).toBeCloseTo(194, 9);
		expect(s.models?.BTCUSDT.peak).toBeCloseTo(194, 9);
	});

	it("opens a day entry at the value of a position held before the fill", () => {
		const s = newState(CAPITAL, T0);
		s.positions.ETHUSDT = 1;
		mark(s, "ETHUSDT", 3_000);
		applyFill(s, order({ symbol: "ETHUSDT" }), fill(1, 3_000, 3));
		expect(s.day.symbols.ETHUSDT).toEqual({ startValue: 3_000, flow: -3_003 });
		expect(s.positions.ETHUSDT).toBe(2);
	});

	it("rolls the day only when the UTC date changes", () => {
		const s = newState(CAPITAL, T0);
		s.cash = 94_000;
		s.positions = { BTCUSDT: 0.1, ETHUSDT: 1 };
		mark(s, "BTCUSDT", 60_000);
		rollDay(s, T0 + 13 * 3_600_000, LIMITS.haltAgeMs); // 23:00 UTC, same day
		expect(s.day).toEqual({
			date: "2026-11-20",
			startEquity: CAPITAL,
			symbols: {},
		});
		const midnight = T0 + 14 * 3_600_000;
		rollDay(s, midnight, LIMITS.haltAgeMs); // BTC mark is 14 h old: deferred
		expect(s.day.date).toBe("2026-11-20");
		s.marks.BTCUSDT.at = midnight;
		rollDay(s, midnight, LIMITS.haltAgeMs);
		expect(s.day).toEqual({
			date: "2026-11-21",
			startEquity: 100_000,
			symbols: {
				BTCUSDT: { startValue: 6_000, flow: 0 },
				ETHUSDT: { startValue: 0, flow: 0 },
			},
		});
	});

	it("sums the closed days of the last 365 into the loss budget", () => {
		const s = newState(CAPITAL, T0);
		s.cash = CAPITAL - 100; // today: -100
		rollDay(s, T0 + 86_400_000, 1e12); // closes it
		s.cash -= 200; // new day: -200
		expect(yearLoss(s)).toBe(300);
		rollDay(s, T0 + 365 * 86_400_000, 1e12); // the first day leaves the window
		expect(yearLoss(s)).toBe(200);
	});

	it.each<
		[string, { cash?: number; hwm?: number; startValue?: number }, string[]]
	>([
		["daily loss at the limit", { cash: 99_000 }, ["daily_loss"]],
		["daily loss under the limit", { cash: 99_000.01 }, []],
		["drawdown at the limit", { hwm: 103_000 }, ["drawdown"]],
		["drawdown under the limit", { hwm: 102_999.99 }, []],
		["symbol loss at the limit", { startValue: 1_000 }, ["daily_loss_symbol"]],
		["symbol loss under the limit", { startValue: 999.99 }, []],
	])(
		"limitBreaches: %s",
		(_n, { cash = CAPITAL, hwm = CAPITAL, startValue }, reasons) => {
			const s = { ...newState(CAPITAL, T0), cash, hwm };
			if (startValue) {
				s.day.symbols.BTCUSDT = { startValue, flow: 0 };
			}
			expect(limitBreaches(s, LIMITS).map((b) => b.reason)).toEqual(reasons);
		}
	);

	it("limitBreaches raises the high-water mark and names the symbol", () => {
		const s = newState(CAPITAL, T0);
		s.cash = 120_000;
		s.day.symbols.ETHUSDT = { startValue: 2_000, flow: 0 };
		expect(limitBreaches(s, LIMITS)).toEqual([
			{ symbol: "ETHUSDT", reason: "daily_loss_symbol" },
		]);
		expect(s.hwm).toBe(120_000);
	});

	it.each<[string, Partial<BrokerAccount>, Partial<RiskState>, string[]]>([
		["matching", {}, {}, []],
		["position drift of 1e-9", { positions: { BTCUSDT: 1e-9 } }, {}, []],
		[
			"position drift of 2e-9",
			{ positions: { BTCUSDT: 2e-9 } },
			{},
			["position:BTCUSDT"],
		],
		[
			"position held only by us",
			{},
			{ positions: { ETHUSDT: 1 } },
			["position:ETHUSDT"],
		],
		[
			"open order missing at the broker",
			{},
			{ orders: { o1: order({}) } },
			["open_orders"],
		],
		[
			"open order only at the broker",
			{ openOrders: ["x"] },
			{},
			["open_orders"],
		],
		[
			"different open order at the broker",
			{ openOrders: ["x"] },
			{ orders: { o1: order({}) } },
			["open_orders"],
		],
		[
			"same open order, final orders ignored",
			{ openOrders: ["o1"] },
			{
				orders: {
					o1: order({ status: "partially_filled" }),
					o2: order({ clientOrderId: "o2", status: "filled" }),
				},
			},
			[],
		],
		["balance drift at the tolerance", { cash: CAPITAL + 100 }, {}, []],
		[
			"balance drift over the tolerance",
			{ cash: CAPITAL - 100.01 },
			{},
			["balance"],
		],
	])("reconciliationDiffs: %s", (_n, account, ours, diffs) => {
		const s = { ...newState(CAPITAL, T0), ...ours };
		const broker = {
			cash: CAPITAL,
			positions: {},
			openOrders: [],
			startedAt: T0,
			fees: 0,
			...account,
		};
		expect(reconciliationDiffs(s, broker, LIMITS)).toEqual(diffs);
	});

	it("portfolio: empty book is valid, positions page by symbol, an old mark is flagged, a symbol without alias has no sector", async () => {
		const { svc } = await started({
			sectors: {
				current: () => ({
					status: "copy",
					at: T0,
					sectors: { AAAUSDT: "crypto" },
				}),
			},
		});
		expect(svc.portfolio({ limit: 2 })).toMatchObject({
			cash: CAPITAL,
			equity: CAPITAL,
			dailyPnl: 0,
			stale: false,
			positions: [],
			nextCursor: null,
		});
		const s = (svc as any)._ctx.state as RiskState;
		s.positions = { AAAUSDT: 1, BBBUSDT: -2, CCCUSDT: 3, ZEROUSDT: 0 };
		s.marks = {
			AAAUSDT: { price: 10, at: T0 },
			BBBUSDT: { price: 5, at: T0 },
			CCCUSDT: { price: 1, at: T0 - LIMITS.haltAgeMs - 1 },
		};
		s.cash = CAPITAL - 6;
		const first = svc.portfolio({ limit: 2 });
		expect(
			first.positions.map((p) => [p.symbol, p.value, p.stale, p.sector])
		).toEqual([
			["AAAUSDT", 10, false, "crypto"],
			["BBBUSDT", -10, false, null],
		]);
		expect(first.sectors).toEqual({
			status: "copy",
			at: new Date(T0).toISOString(),
		});
		expect([first.nextCursor, first.stale, first.dailyPnl]).toEqual([
			"BBBUSDT",
			true,
			-3,
		]);
		const last = svc.portfolio({ after: "BBBUSDT", limit: 2 });
		expect(last.positions).toMatchObject([{ symbol: "CCCUSDT", stale: true }]);
		expect(last.nextCursor).toBeNull();
	});
	it("daily statement: one row per UTC day through a restart, a missed day stays absent, an unreadable file is left alone", async () => {
		const daily = new MemoryStore<Record<string, DailyRow>>();
		const first = await started({ daily });
		const today = new Date(world.clock).toISOString().slice(0, 10);
		await first.svc.tick();
		(first.svc as any)._ctx.state.cash -= 1_000;
		await first.svc.tick();
		const restarted = await started({ daily, store: first.store });
		await restarted.svc.tick();
		expect(Object.keys(daily.value ?? {})).toEqual([today]);
		expect(restarted.svc.history({ from: "2100-01-01" }).days).toEqual([]);
		expect(restarted.svc.history({}).days).toMatchObject([
			{ date: today, cash: CAPITAL - 1_000, loss: 1_000, invested: 0 },
		]);
		const s = (restarted.svc as any)._ctx.state as RiskState;
		s.positions = { BTCUSDT: 1 };
		s.marks.BTCUSDT = { price: 1_000, at: world.clock };
		world.clock += 86_400_000; // past midnight, the held mark is stale: no roll, no row for J+1
		await restarted.svc.tick();
		expect(Object.keys(daily.value ?? {})).toEqual([today]);
		world.clock += 86_400_000;
		s.positions = {};
		await restarted.svc.tick();
		const later = new Date(world.clock).toISOString().slice(0, 10);
		expect(Object.keys(daily.value ?? {})).toEqual([today, later]);

		const broken = new MemoryStore<Record<string, DailyRow>>();
		broken.value = { "2026-01-01": daily.value?.[today] as DailyRow };
		broken.unreadable = true;
		const ctx = await started({ daily: broken });
		await ctx.svc.tick();
		expect(ctx.svc.history({})).toMatchObject({ unreadable: true, days: [] });
		expect(Object.keys(broken.value ?? {})).toEqual(["2026-01-01"]);
		expect(ctx.svc.status().ready).toBe(true);
	});
	it("daily statement: fees, exposure and orders per day and over the period; a row written before them reads as 0", async () => {
		const daily = new MemoryStore<Record<string, DailyRow>>();
		const legacy = { equity: CAPITAL, cash: CAPITAL, invested: 0, gain: 0 };
		daily.value = {
			"2026-01-01": { ...legacy, loss: 0, worstDrawdown: 0 } as DailyRow,
		};
		const { svc } = await started({ daily });
		expect((await svc.submitIntent(eth())).status).toBe("filled");
		expect((await svc.submitIntent(eth({ quantity: 5 }))).status).toBe(
			"rejected"
		);
		await svc.tick();
		const { days, totals } = svc.history({});
		expect(days[0]).toMatchObject({
			fees: 0,
			exposure: 0,
			ordersFilled: 0,
			ordersRejected: 0,
		});
		const today = days[1];
		expect(today.fees).toBeGreaterThan(0);
		expect(today.exposure).toBeCloseTo(today.invested / today.equity, 12);
		expect(today).toMatchObject({ ordersFilled: 1, ordersRejected: 1 });
		expect(totals).toEqual({
			fees: today.fees,
			averageExposure: today.exposure / 2,
			ordersFilled: 1,
			ordersRejected: 1,
		});
	});
});
