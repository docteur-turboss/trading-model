import { describe, expect, it } from "@jest/globals";
import { BINANCE_WEIGHTS } from "../../../../../src/adapters/outbound/binance/weights";

describe("BINANCE_WEIGHTS", () => {
	it.each([
		[undefined, 5],
		[1, 5],
		[100, 5],
		[101, 25],
		[500, 25],
		[501, 50],
		[1000, 50],
		[1001, 250],
		[5000, 250],
	])("depth(%s) weighs %i", (limit, weight) => {
		expect(BINANCE_WEIGHTS.depth(limit)).toBe(weight);
	});

	it("candlesticks weighs 2", () => {
		expect(BINANCE_WEIGHTS.candlesticks()).toBe(2);
	});

	it.each([
		[0, 80],
		[1, 2],
		[20, 2],
		[21, 40],
		[100, 40],
		[101, 80],
	])("change24hrStats of %i symbols weighs %i", (symbols, weight) => {
		expect(BINANCE_WEIGHTS.change24hrStats(symbols)).toBe(weight);
	});
});
