import type { CandleData } from "@trading-model/contracts/market-data.types";
import { applyInputMask, inputGroupNames } from "../../src/agent/input-mask";
import { candleSteps } from "../../src/features/feature-builder";
import {
	addMarketGroups,
	MARKET_GROUPS,
	MARKET_LOOKBACK_BARS,
	summarizeBook,
} from "../../src/features/market-groups";

const candles = Array.from({ length: 3000 }, (_, i) => ({
	timestamp: i * 60_000,
	closeTimestamp: i * 60_000 + 59_999,
	open: 100 + (i % 7),
	high: 110 + (i % 5),
	low: 90,
	close: 100 + (i % 11),
	volume: 1 + (i % 3),
})) as unknown as CandleData[];
const books = candles
	.map((candle, i) => ({
		timestamp: candle.timestamp,
		bids: [[99, 1 + (i % 4)] as [number, number]],
		asks: [[101, 2] as [number, number]],
	}))
	.map(summarizeBook);

function inputs(count: number, taken = books): number[][] {
	const window = candles.slice(0, count);
	const steps = candleSteps(window);
	addMarketGroups(steps, window, taken);
	return steps.map((step) => [...step.features.toFloat32Array()]);
}

it("is point in time and deterministic (ADR-0030)", () => {
	const all = inputs(3000);
	expect(inputs(1600)).toEqual(all.slice(0, 1599));
	expect(inputs(3000)).toEqual(all);
});

it("gives a bar the same group inputs from any window of MARKET_LOOKBACK_BARS or more", () => {
	const groups = (from: number) => {
		const window = candles.slice(from);
		const steps = candleSteps(window);
		addMarketGroups(steps, window, books.slice(from));
		return [...steps[steps.length - 1].features.signals];
	};
	const full = groups(0);
	expect(groups(candles.length - MARKET_LOOKBACK_BARS - 1)).toEqual(full);
	expect(full.filter((value) => value !== 0).length).toBeGreaterThan(40);
});

it("masks each group alone, and reads zeros without data", () => {
	const names = inputGroupNames(["BTC:a:b"], true);
	const input = new Float32Array(
		18 + 3 + MARKET_GROUPS.flatMap((g) => g.fields).length
	).fill(1);
	let start = 21;
	for (const { name, fields } of MARKET_GROUPS) {
		const masked = applyInputMask(
			input,
			names.map((group) => group !== name)
		);
		expect([...masked].map((value, i) => (value ? -1 : i))).toEqual(
			[...input].map((_, i) =>
				i >= start && i < start + fields.length ? i : -1
			)
		);
		start += fields.length;
	}
	// Books older than 5 minutes: zeros.
	expect(inputs(3000, books.slice(0, 1))[198].slice(-5)).toEqual([
		0, 0, 0, 0, 0,
	]);
});
