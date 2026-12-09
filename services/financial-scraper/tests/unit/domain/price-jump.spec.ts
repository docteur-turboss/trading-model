import { dropPriceJumps } from "../../../src/domain/price-jump";

const series = (closes: number[]) =>
	closes.map((close, i) => ({ close, timestamp: i })) as never[];

describe("dropPriceJumps", () => {
	it.each([
		["a lone x10 candle", [600_000], []],
		["one aberrant of two, first", [600_000, 60_100], [60_100]],
		["two agreeing jumps", [600_000, 600_100], []],
		[
			"a durable level change",
			[600_000, 600_100, 600_200],
			[600_000, 600_100, 600_200],
		],
	])("against the last stored close: %s", (_, closes, expected) => {
		const { kept, dropped } = dropPriceJumps(series(closes), 60_000);
		expect(kept.map((candle) => candle.close)).toEqual(expected);
		expect(dropped).toHaveLength(closes.length - expected.length);
	});
});
