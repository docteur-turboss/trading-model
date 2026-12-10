import { describe, expect, it } from "@jest/globals";
import { BINANCE_WEIGHTS } from "../../../../../src/adapters/outbound/binance/weights";

describe("BINANCE_WEIGHTS", () => {
	it.each([
		[undefined, 5],
		[101, 25],
		[501, 50],
		[1001, 250],
	])("depth(%s) weighs %i", (limit, weight) => {
		expect(BINANCE_WEIGHTS.depth(limit)).toBe(weight);
	});

	it.each([
		[21, 40],
		[101, 80],
	])("change24hrStats of %i symbols weighs %i", (symbols, weight) => {
		expect(BINANCE_WEIGHTS.change24hrStats(symbols)).toBe(weight);
	});
});
