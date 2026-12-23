import type { CandleData } from "@trading-model/contracts/market-data.types";
import { applyInputMask, inputGroupNames } from "../../src/agent/input-mask";
import { candleSteps } from "../../src/features/feature-builder";
import {
	addMarketGroups,
	aggregate,
	MARKET_GROUPS,
	MARKET_LOOKBACK_BARS,
	summarizeBook,
	summarizeTradeBar,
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
const trades = candles.map(({ timestamp }, i) =>
	summarizeTradeBar({
		timestamp,
		tradeCount: 4,
		volume: 8 + (i % 3),
		buyVolume: 2,
		maxTradeQuantity: 3,
	})
);

function inputs(count: number, records = { books, trades }): number[][] {
	const window = candles.slice(0, count);
	const steps = candleSteps(window);
	addMarketGroups(steps, window, records);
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
		addMarketGroups(steps, window, {
			books: books.slice(from),
			trades: trades.slice(from),
		});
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
	// Books older than 5 minutes and a minute without trade: zeros.
	const stale = { books: books.slice(0, 1), trades: trades.slice(0, 199) };
	expect(inputs(3000, stale)[198].slice(-8)).toEqual(new Array(8).fill(0));
	// Step 197 is candle 198: its own minute, volume 8 over 4 trades.
	const [share, mean, max] = inputs(3000, stale)[197].slice(-3);
	expect(share).toBeCloseTo(2 / 8);
	expect(mean).toBeCloseTo(1, 0);
	expect(max).toBeCloseTo(1);
});

test("aggregate equals the slice-based reference on a series with gaps", () => {
	const reference = (list: CandleData[], minutes: number) => {
		const barMs = minutes * 60_000;
		const out: CandleData[] = [];
		for (let end = minutes; end <= list.length; end++) {
			const part = list.slice(end - minutes, end);
			const [first] = part;
			if (first.timestamp % barMs !== 0) {
				continue;
			}
			out.push({
				...first,
				high: Math.max(...part.map((b) => b.high)),
				low: Math.min(...part.map((b) => b.low)),
				close: part[minutes - 1].close,
				volume: part.reduce((s, b) => s + b.volume, 0),
				closeTimestamp: first.timestamp + barMs - 1,
			} as unknown as CandleData);
		}
		return out;
	};
	const gappy = candles.filter((_, i) => i % 17 !== 3 && i % 29 !== 5);
	for (const minutes of [5, 15, 60]) {
		const got = aggregate(gappy, minutes);
		expect(got.length).toBeGreaterThan(0);
		expect(got).toEqual(reference(gappy, minutes));
	}
});
