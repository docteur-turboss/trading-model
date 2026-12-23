import { describe, expect, test } from "@jest/globals";
import type { DecimalPrecision } from "@trading-model/primitives/primitives";
import {
	Cash,
	Percentage,
	Price,
	Volume,
} from "@trading-model/primitives/primitives";
import {
	createWallet,
	holdReferencePnl,
	MultiAssetWallet,
} from "../../../src/env/multi-asset-wallet";
import { makePRNG } from "../../../src/prng";

const cashOf = (w: ReturnType<typeof createWallet>) =>
	w.getValuation() - w.getPosition() * w.getPrice();

const make = (cfg: Partial<Parameters<typeof createWallet>[0]> = {}) =>
	createWallet({
		initialCash: Cash.of(1000),
		initialPrice: Price.of(50),
		feeRate: Percentage.of(0),
		executionCostRate: Percentage.of(0),
		...cfg,
	});

describe("Wallet module", () => {
	test.each([
		["Invalid initialPrice: 0", { initialPrice: Price.of(0) }],
		["Invalid feeRate", { feeRate: Percentage.of(1) }],
		["Invalid feeRate", { feeRate: Percentage.of(-0.1) }],
		["Invalid executionCostRate", { executionCostRate: Percentage.of(1) }],
		["Invalid maxExposureFraction", { maxExposureFraction: 0 }],
		["Invalid maxExposureFraction", { maxExposureFraction: -1 }],
		["Invalid maxExposureFraction", { maxExposureFraction: Number.NaN }],
		["Invalid decimals", { decimals: 0 as DecimalPrecision }],
		["Invalid decimals", { decimals: 16 as DecimalPrecision }],
		["Invalid decimals", { decimals: 2.5 as DecimalPrecision }],
	])("throws %s for %o", (message, cfg) => {
		expect(() => make(cfg)).toThrow(message);
	});

	test("tracks cash, position, valuation and PnL, all restored by reset", () => {
		const wallet = make({
			initialCash: Cash.of(500),
			initialPrice: Price.of(20),
			maxExposureFraction: 1,
		});
		const state = () => [
			cashOf(wallet),
			wallet.getPosition(),
			wallet.getPrice(),
			wallet.getValuation(),
			wallet.getPnL(),
		];
		expect(state()).toEqual([500, 0, 20, 500, 0]);

		expect(wallet.buy(Volume.of(10))).toBe(true);
		wallet.setPrice(Price.of(25));
		expect(wallet.sell(Volume.of(4))).toBe(true);
		expect(state()).toEqual([400, 6, 25, 550, 50]);

		wallet.reset();
		expect(state()).toEqual([500, 0, 20, 500, 0]);
	});

	test("totals fees and execution cost of a buy and a sell, zero after reset", () => {
		const wallet = make({
			initialPrice: Price.of(100),
			feeRate: Percentage.of(0.01),
			executionCostRate: Percentage.of(0.005),
		});
		wallet.buy(Volume.of(1));
		wallet.sell(Volume.of(1));
		expect(wallet.getCostsPaid()).toEqual({
			feesPaid: 2,
			executionCostPaid: 1,
		});
		wallet.reset();
		expect(wallet.getCostsPaid()).toEqual({
			feesPaid: 0,
			executionCostPaid: 0,
		});
	});

	test("refuses a buy beyond the cash, a zero amount and an oversell", () => {
		const wallet = make({
			initialCash: Cash.of(100),
			feeRate: Percentage.of(0.01),
			maxExposureFraction: 1,
		});
		expect(wallet.buy(Volume.of(3))).toBe(false);
		expect(wallet.buy(Volume.of(0))).toBe(false);
		expect(wallet.getValuation()).toBe(100);
		expect(wallet.getPosition()).toBe(0);

		wallet.buy(Volume.of(1));
		expect(wallet.sell(Volume.of(0))).toBe(false);
		expect(wallet.sell(Volume.of(5))).toBe(false);
		expect(wallet.getPosition()).toBe(1);
	});

	// cap = 0.5 * 1000 / price units
	test.each([
		[50, 10],
		[0.01, 50000],
	])("reduces a buy past the exposure cap at price %p", (price, cap) => {
		const wallet = make({
			initialPrice: Price.of(price),
			maxExposureFraction: 0.5,
		});
		expect(wallet.buy(Volume.of(cap / 2))).toBe(true);
		expect(wallet.buy(Volume.of(cap / 2 + 1))).toBe(true);
		expect(wallet.getPosition()).toBeCloseTo(cap, 6);
		expect(wallet.buy(Volume.of(1))).toBe(false);
	});

	test("reduces the buy to the exposure cap at the fill price, not the marked price", () => {
		const wallet = make({
			initialPrice: Price.of(100),
			maxExposureFraction: 0.5,
		});
		// 100 % of the cap sized at the close (5 units), filled 5 % above it
		expect(wallet.buy(Volume.of(5), Price.of(105))).toBe(true);
		expect(wallet.getPosition() * 105).toBeLessThanOrEqual(500 + 1e-6);
		expect(wallet.getPosition()).toBeCloseTo(500 / 105, 6);
	});

	describe("Execution at a fill price with half-spread and slippage", () => {
		const costly = () =>
			make({
				initialPrice: Price.of(100),
				feeRate: Percentage.of(0.001),
				executionCostRate: Percentage.of(0.0005),
				maxExposureFraction: 0.3,
			});

		// 2 × 110 × 1.0005 = 220.11, fee 0.22011; no fill price: the close 100
		test.each([
			[2, Price.of(110), 220.11 + 0.22011],
			[1, undefined, 100.05 + 0.10005],
		])(
			"a buy of %p at %p pays fill × (1 + cost) plus the fee, marked at the close",
			(amount, fill, paid) => {
				const wallet = costly();
				expect(wallet.buy(Volume.of(amount), fill)).toBe(true);
				expect(cashOf(wallet)).toBeCloseTo(1000 - paid, 8);
				expect(wallet.getPrice()).toBe(100);
			}
		);

		test("a sale receives fill × (1 − cost) minus the fee", () => {
			const wallet = costly();
			wallet.buy(Volume.of(2), Price.of(100));
			const cash = cashOf(wallet);
			expect(wallet.sell(Volume.of(2), Price.of(110))).toBe(true);
			// 2 × 110 × 0.9995 = 219.89, fee 0.21989
			expect(cashOf(wallet)).toBeCloseTo(cash + 219.89 - 0.21989, 8);
		});

		test("rejects an invalid fill price", () => {
			expect(() => costly().buy(Volume.of(1), Number.NaN as never)).toThrow(
				"fill price received invalid value"
			);
		});
	});
});

describe("MultiAssetWallet", () => {
	const shared = {
		initialCash: Cash.of(1000),
		initialPrice: Price.of(50),
		feeRate: Percentage.of(0.001),
		executionCostRate: Percentage.of(0.0005),
		maxExposureFraction: 0.5,
	};
	const cash = (w: MultiAssetWallet) =>
		w.valuation() -
		w.position("A") * w.price("A") -
		w.position("B") * w.price("B");

	test("assets share one cash balance that never goes negative", () => {
		const w = new MultiAssetWallet(shared, ["A", "B"]);
		expect(w.buy("A", Volume.of(10), Price.of(50))).toBe(true);
		expect(w.buy("B", Volume.of(10), Price.of(50))).toBe(false);
		expect(cash(w)).toBeGreaterThanOrEqual(0);
		expect(w.position("B")).toBe(0);
		expect(w.valuation()).toBeLessThan(1000);
	});

	test("leverage and hedge: borrows, shorts at the bar price, pays financing, is margin called", () => {
		const w = new MultiAssetWallet(
			{
				...shared,
				maxExposureFraction: 1,
				maxLeverage: 2,
				maxHedgeFraction: 0.5,
			},
			["A", "B"]
		);
		expect(w.buy("A", Volume.of(30), Price.of(50))).toBe(true);
		expect(w.sell("B", Volume.of(100), Price.of(50))).toBe(true);
		expect(w.position("B")).toBe(-10);
		const before = Number(w.valuation());
		w.setPrice("B", Price.of(60));
		expect(before - Number(w.valuation())).toBeCloseTo(100, 6);
		const held = cash(w);
		w.finance(0.01);
		// Short 10 x 60.
		expect(held - cash(w)).toBeCloseTo((Math.max(0, -held) + 600) * 0.01, 6);
		expect(w.marginCall()).toBe(false);
		w.setPrice("A", Price.of(20));
		expect(w.marginCall()).toBe(true);
		expect([w.position("A"), w.position("B")]).toEqual([0, 0]);
	});

	test("rejects unknown assets and duplicate lists", () => {
		const w = new MultiAssetWallet(shared, ["A"]);
		expect(() => w.position("Z")).toThrow("unknown asset");
		expect(() => new MultiAssetWallet(shared, ["A", "A"])).toThrow();
	});
});

describe("holdReferencePnl", () => {
	const params = {
		initialCash: Cash.of(1000),
		initialPrice: Price.of(1),
		feeRate: Percentage.of(0.001),
		executionCostRate: Percentage.of(0.0005),
	};

	test("buys an equal share of the cap once, pays the costs, then follows the prices", () => {
		const rng = makePRNG(7);
		const btc = Array.from({ length: 20 }, () => 50 + 10 * rng());
		const eth = Array.from({ length: 20 }, () => 5 + rng());
		const pnl = holdReferencePnl(params, { btc, eth });
		expect(pnl).toHaveLength(20);
		expect(pnl[0]).toBeLessThan(0);
		expect(pnl[0]).toBeGreaterThan(-0.2);
		const held = 50 / 1.01;
		expect(pnl[19]).toBeCloseTo(
			(held / btc[0]) * (btc[19] - btc[18]) +
				(held / eth[0]) * (eth[19] - eth[18]),
			4
		);
		expect(holdReferencePnl(params, { btc, eth })).toEqual(pnl);
	});
});
