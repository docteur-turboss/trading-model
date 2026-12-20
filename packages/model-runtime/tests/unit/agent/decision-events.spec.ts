import { describe, expect, it } from "@jest/globals";
import { AGENT_STATE_DIM } from "../../../src/agent/agent-state";
import {
	type DecisionGenome,
	decisionBars,
	expectedInputDim,
	marketInputDim,
} from "../../../src/agent/decision-events";
import { FeatureVector } from "../../../src/feature-vector";
import { FEATURE_DIM } from "../../../src/feature-vector-codec";
import {
	MARKET_GROUP_FIELDS,
	MARKET_GROUPS,
} from "../../../src/features/market-groups";

/** Genes that fire on nothing by themselves: tests switch one detector on. */
const QUIET: DecisionGenome = {
	mode: "on_event",
	priceMove: 1e9,
	volumeMultiple: 1e9,
	minGap: 1,
};

const horizonOf = (gene: Partial<DecisionGenome> = {}) => ({
	frameSkip: 1,
	decision: { ...QUIET, ...gene },
});

/** `length` bars at `price(index)`; bars in `spikes` carry a volume of 9 deviations; `inputs` set market group fields on the bars of `at`. */
const market = (
	length: number,
	{
		spikes = [] as number[],
		price = (_index: number): number => 100,
		at = [] as number[],
		inputs = {} as Record<string, number>,
	} = {}
) =>
	Array.from({ length }, (_unused, index) => {
		const features = new FeatureVector(new Float32Array([0]));
		features.candle.volumeRatio = (spikes.includes(index) ? 9 : 0) as never;
		const signals = new Float32Array(MARKET_GROUP_FIELDS.length);
		if (at.includes(index)) {
			for (const [field, value] of Object.entries(inputs)) {
				signals[MARKET_GROUP_FIELDS.indexOf(field)] = value;
			}
		}
		features.signals = signals;
		return { features, price: price(index) };
	});

const bookBars = (value: number, gene = 0.5) =>
	decisionBars(
		market(20, { at: [5], inputs: { "OrderBook:Imbalance10": value } }),
		horizonOf({ bookImbalance: gene }) as never
	);

const tradeBars = (value: number, gene = 8) =>
	decisionBars(
		market(20, { at: [7], inputs: { "Trades:MaxSize": value } }),
		horizonOf({ tradeMultiple: gene }) as never
	);

describe("decision event detectors", () => {
	it("a detector reads closed bars only: later bars do not change it", () => {
		const horizon = horizonOf({ priceMove: 0.1, volumeMultiple: 3 }) as never;
		const jump = (index: number) => (index >= 12 ? 120 : 100);
		const full = decisionBars(
			market(30, { spikes: [4, 20], price: jump }),
			horizon
		);
		const cut = decisionBars(market(10, { spikes: [4] }), horizon);
		expect(cut).toEqual([4]);
		expect(full.slice(0, 1)).toEqual(cut);
		// the 20 % jump at bar 12 fires on its own bar, not before
		expect(full).toContain(12);
		expect(full).not.toContain(11);
	});

	it("minGap holds over a burst of events", () => {
		const burst = market(30, { spikes: [3, 4, 5, 6, 7, 20] });
		const at = (minGap: number) =>
			decisionBars(burst, horizonOf({ volumeMultiple: 3, minGap }) as never);
		expect(at(1)).toEqual([3, 4, 5, 6, 7, 20]);
		expect(at(4)).toEqual([3, 7, 20]);
	});

	it("the book imbalance fires at its threshold in absolute value, not just below", () => {
		expect(bookBars(0.5)).toEqual([5]);
		expect(bookBars(-0.5)).toEqual([5]);
		expect(bookBars(0.49)).toEqual([]);
		expect(bookBars(-0.49)).toEqual([]);
	});

	it("the trade detector fires at its multiple, not just below", () => {
		expect(tradeBars(8)).toEqual([7]);
		expect(tradeBars(7.5)).toEqual([]);
	});

	it("the book and trade detectors read closed bars only", () => {
		const inputs = { "OrderBook:Imbalance10": 0.9, "Trades:MaxSize": 9 };
		const horizon = horizonOf({
			bookImbalance: 0.5,
			tradeMultiple: 8,
		}) as never;
		const early = decisionBars(market(20, { at: [5], inputs }), horizon);
		const later = decisionBars(market(20, { at: [5, 12], inputs }), horizon);
		expect(early).toEqual([5]);
		expect(later.filter((bar) => bar < 12)).toEqual(early);
	});

	it("a masked-off group silences its detector; a genome without the genes ignores the inputs", () => {
		const book = market(20, {
			at: [5],
			inputs: { "OrderBook:Imbalance10": 0.9 },
		});
		const trade = market(20, { at: [7], inputs: { "Trades:MaxSize": 9 } });
		const genes = horizonOf({ bookImbalance: 0.5, tradeMultiple: 8 }) as never;
		const mask = (off: string) =>
			MARKET_GROUPS.map((group) => group.name !== off);
		expect(decisionBars(book, genes)).toEqual([5]);
		expect(decisionBars(book, genes, mask("order-book"))).toEqual([]);
		expect(decisionBars(book, genes, mask("trades"))).toEqual([5]);
		expect(decisionBars(trade, genes)).toEqual([7]);
		expect(decisionBars(trade, genes, mask("trades"))).toEqual([]);
		expect(decisionBars(trade, genes, mask("order-book"))).toEqual([7]);
		expect(decisionBars(book, horizonOf() as never)).toEqual([]);
	});

	it("the moving average cross fires on the bar where the averages swap, from closed bars", () => {
		const horizon = horizonOf({ maFast: 2, maSlow: 4 }) as never;
		// falls to bar 9 then rises: fast crosses above slow at bar 10
		const price = (index: number) =>
			index <= 9 ? 100 - index : 91 + 4 * (index - 9);
		const steps = market(20, { price });
		expect(decisionBars(steps, horizon)[0]).toBe(10);
		expect(decisionBars(steps.slice(0, 10), horizon)).toEqual([]);
	});

	it("the cross needs the averages to swap sides: touching does not count, bar maSlow is the first", () => {
		const horizon = horizonOf({ maFast: 1, maSlow: 2 }) as never;
		const bars = (prices: number[]) =>
			decisionBars(market(prices.length, { price: (i) => prices[i] }), horizon);
		expect(bars([100, 101, 100])).toEqual([2]);
		expect(bars([100, 101, 101, 100])).toEqual([]);
		expect(bars([100, 101, 102, 103])).toEqual([]);
	});

	it("rolling sums give the direct-sum decisions on anchored volume and the cross", () => {
		let seed = 7;
		const random = () => {
			seed = (seed * 16807) % 2147483647;
			return seed / 2147483647;
		};
		const anchorBars = 8;
		const steps = market(120).map((step) => ({
			...step,
			price: 100 + 10 * random(),
			volume: 1e6 + 1e5 * random(),
		}));
		const direct = steps.flatMap((step, index) => {
			const window = steps.slice(index - anchorBars + 1, index + 1);
			const mean = (items: typeof steps) =>
				items.reduce((sum, item) => sum + item.price, 0) / items.length;
			const gap = (end: number) =>
				Math.sign(
					mean(steps.slice(end - 1, end + 1)) -
						mean(steps.slice(end - 4, end + 1))
				);
			const volumes = window.map((item) => item.volume);
			const avg = volumes.reduce((a, b) => a + b, 0) / anchorBars;
			const std = Math.sqrt(
				volumes.reduce((a, b) => a + (b - avg) ** 2, 0) / (anchorBars - 1)
			);
			const cross =
				index >= 5 &&
				gap(index) !== 0 &&
				gap(index - 1) !== 0 &&
				gap(index) !== gap(index - 1);
			return index >= anchorBars && (step.volume / std >= 40 || cross)
				? [index]
				: [];
		});
		const horizon = horizonOf({
			priceMove: 9,
			volumeMultiple: 40,
			anchorBars,
			maFast: 2,
			maSlow: 5,
		}) as never;
		expect(decisionBars(steps as never, horizon)).toEqual(direct);
		expect(direct.length).toBeGreaterThan(5);
	});
});

describe("network input dimensions", () => {
	const every = { frameSkip: 1 };
	const onEvent = horizonOf();

	it("marketInputDim adds one event input only in on_event mode", () => {
		expect(marketInputDim(every)).toBe(FEATURE_DIM + AGENT_STATE_DIM);
		expect(marketInputDim(onEvent)).toBe(FEATURE_DIM + AGENT_STATE_DIM + 1);
	});

	it("expectedInputDim adds the market groups only when the manifest carries every field", () => {
		const base = marketInputDim(onEvent);
		expect(expectedInputDim(onEvent, undefined)).toEqual({
			dim: base,
			marketGroups: false,
		});
		expect(expectedInputDim(onEvent, MARKET_GROUP_FIELDS.slice(1))).toEqual({
			dim: base,
			marketGroups: false,
		});
		expect(expectedInputDim(onEvent, MARKET_GROUP_FIELDS)).toEqual({
			dim: base + MARKET_GROUP_FIELDS.length,
			marketGroups: true,
		});
	});
});
