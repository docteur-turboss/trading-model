import { describe, expect, it } from "@jest/globals";
import {
	marketableLimit,
	PerOrderLimits,
	worstPriceFactor,
} from "../../src/order-intent";

describe("order-intent", () => {
	it("prices the marketable limit at the far end of the band on both sides", () => {
		expect(marketableLimit("buy", 100, { priceBandPct: 0.01 })).toBeCloseTo(
			101
		);
		expect(marketableLimit("sell", 100, { priceBandPct: 0.01 })).toBeCloseTo(
			99
		);
		expect(worstPriceFactor(0.01)).toBeCloseTo(1.01 / 0.99);
	});

	it("defaults the per-order caps and refuses one above its ceiling", () => {
		expect(PerOrderLimits.parse({})).toEqual({
			orderNotionalPct: 0.05,
			priceBandPct: 0.01,
		});
		expect(() => PerOrderLimits.parse({ orderNotionalPct: 0.11 })).toThrow();
	});
});
