import { describe, expect, it } from "@jest/globals";
import { decisionBars } from "@trading-model/model-runtime/agent/decision-events";
import { FeatureVector } from "@trading-model/model-runtime/feature-vector";
import {
	MARKET_GROUP_FIELDS,
	MARKET_GROUPS,
} from "@trading-model/model-runtime/features/market-groups";
import { Cash, Price } from "@trading-model/primitives/primitives";
import { NETWORK_INPUT_LAYOUT } from "../../../../src/domain/agent/agent-state";
import { evalPhase } from "../../../../src/domain/genetic-algorithm/evaluation-phase";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import {
	createDecisionGenome,
	crossoverDecision,
	mutateDecision,
} from "../../../../src/domain/genetic-algorithm/genome-rl/decision";
import type { RLBackend } from "../../../../src/domain/genetic-algorithm/rl-backend";
import { trainPhase } from "../../../../src/domain/genetic-algorithm/training-phase";
import {
	type Genome,
	genomeWithRl,
	stubBackend,
} from "../../../support/ga-fixtures";

/** `length` flat bars; the bars in `spikes` carry a volume of 9 deviations. */
const market = (length: number, spikes: number[] = [], jumpAt?: number) =>
	Array.from({ length }, (_unused, index) => {
		const features = new FeatureVector(new Float32Array([0]));
		features.candle.volumeRatio = (spikes.includes(index) ? 9 : 0) as never;
		const price = jumpAt !== undefined && index >= jumpAt ? 120 : 100;
		return { features, price: Price.of(price) };
	});

/** Flat bars with the market group inputs `values` (by field name) on the bars of `at`. */
const withInputs = (
	length: number,
	at: number[],
	values: Record<string, number>,
	prices?: (index: number) => number
) =>
	market(length).map((step, index) => {
		const signals = new Float32Array(MARKET_GROUP_FIELDS.length);
		if (at.includes(index)) {
			for (const [field, value] of Object.entries(values)) {
				signals[MARKET_GROUP_FIELDS.indexOf(field)] = value;
			}
		}
		step.features.signals = signals;
		return prices ? { ...step, price: Price.of(prices(index)) } : step;
	});

const extendedOf = () =>
	({
		...(horizonOf(1) as object),
		decision: {
			...createDecisionGenome(false, true),
			minGap: 1,
			maFast: undefined,
			maSlow: undefined,
		},
	}) as never;

const horizonOf = (minGap: number) => {
	const base = createDefaultGenome("g0_0", undefined, true).rl.horizon;
	return { ...base, decision: { ...base.decision, minGap } } as never;
};

const genomeOf = (minGap: number, gamma = 0.5) =>
	genomeWithRl(
		{ gamma, horizon: horizonOf(minGap) },
		createDefaultGenome("g0_0", undefined, true) as Genome
	);

const flatBackend = (overrides: Partial<RLBackend>) =>
	stubBackend({ getPnL: () => Cash.of(0), ...overrides });

describe("event-driven decisions", () => {
	it("flag off: no decision gene and the base input width", () => {
		const genome = createDefaultGenome("g0_0");
		expect(genome.rl.horizon).not.toHaveProperty("decision");
		expect(genome.network.inputDim).toBe(NETWORK_INPUT_LAYOUT.dim);
		expect(createDefaultGenome("g0_0", undefined, true).network.inputDim).toBe(
			NETWORK_INPUT_LAYOUT.dim + 1
		);
	});

	it("a detector reads closed bars only: later bars do not change it", () => {
		const full = decisionBars(market(30, [4, 20], 12), horizonOf(1));
		const cut = decisionBars(market(10, [4]), horizonOf(1));
		expect(cut).toEqual([4]);
		expect(full.slice(0, 1)).toEqual(cut);
		// the 20 % jump at bar 12 fires on its own bar, not before
		expect(full).toContain(12);
		expect(full).not.toContain(11);
	});

	it("minGap holds over a burst of events", () => {
		const burst = market(30, [3, 4, 5, 6, 7, 20]);
		expect(decisionBars(burst, horizonOf(1))).toEqual([3, 4, 5, 6, 7, 20]);
		expect(decisionBars(burst, horizonOf(4))).toEqual([3, 7, 20]);
	});

	it("crossover keeps the decision genes inside their bounds", () => {
		const { decision } = horizonOf(1) as never as {
			decision: Parameters<typeof crossoverDecision>[0];
		};
		const out = crossoverDecision(decision, decision, () => 1e9);
		expect(out.minGap).toBe(50);
		expect(out.priceMove).toBe(0.05);
	});

	it("the book and trade detectors fire at their threshold, not below, and never when masked off", () => {
		const book = withInputs(20, [5, 9], { "OrderBook:Imbalance10": -0.75 });
		expect(decisionBars(book, extendedOf())).toEqual([5, 9]);
		const below = withInputs(20, [5], { "OrderBook:Imbalance10": 0.69 });
		expect(decisionBars(below, extendedOf())).toEqual([]);
		const trade = withInputs(20, [7], { "Trades:MaxSize": 8 });
		expect(decisionBars(trade, extendedOf())).toEqual([7]);
		const mask = (off: string) =>
			MARKET_GROUPS.map((group) => group.name !== off);
		expect(decisionBars(book, extendedOf(), mask("order-book"))).toEqual([]);
		expect(decisionBars(trade, extendedOf(), mask("trades"))).toEqual([]);
		expect(decisionBars(trade, extendedOf(), mask("order-book"))).toEqual([7]);
		// a genome without the genes decides as before
		expect(decisionBars(book, horizonOf(1))).toEqual([]);
	});

	it("the book and trade detectors read closed bars only", () => {
		const both = { "OrderBook:Imbalance10": 0.9, "Trades:MaxSize": 9 };
		const early = decisionBars(withInputs(20, [5], both), extendedOf());
		const withLater = decisionBars(withInputs(20, [5, 12], both), extendedOf());
		expect(early).toEqual([5]);
		expect(withLater.filter((bar) => bar < 12)).toEqual(early);
	});

	it("the moving average cross fires on the bar where the averages swap, from closed bars", () => {
		const gene = { maFast: 2, maSlow: 4 };
		const horizon = {
			...(horizonOf(1) as object),
			decision: { ...createDecisionGenome(), priceMove: 1, minGap: 1, ...gene },
		} as never;
		// falls to bar 9 then rises: fast crosses above slow at bar 10
		const price = (index: number) =>
			index <= 9 ? 100 - index : 91 + 4 * (index - 9);
		const steps = withInputs(20, [], {}, price);
		const bars = decisionBars(steps, horizon);
		expect(bars[0]).toBe(10);
		expect(decisionBars(steps.slice(0, 10), horizon)).toEqual([]);
	});

	it("rolling sums give the direct-sum decisions on anchored volume and the cross", () => {
		let seed = 7;
		const random = () => {
			seed = (seed * 16807) % 2147483647;
			return seed / 2147483647;
		};
		const anchorBars = 8;
		const steps = withInputs(120, [], {}).map((step) => ({
			...step,
			price: Price.of(100 + 10 * random()),
			volume: 1e6 + 1e5 * random(),
		}));
		const gene = {
			...createDecisionGenome(),
			priceMove: 9,
			volumeMultiple: 40,
			minGap: 1,
			anchorBars,
			maFast: 2,
			maSlow: 5,
		};
		const direct = steps.flatMap((step, index) => {
			const window = steps.slice(index - anchorBars + 1, index + 1);
			const mean = (items: typeof steps) =>
				items.reduce((sum, item) => sum + Number(item.price), 0) / items.length;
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
		const horizon = { ...(horizonOf(1) as object), decision: gene } as never;
		expect(decisionBars(steps as never, horizon)).toEqual(direct);
		expect(direct.length).toBeGreaterThan(5);
	});

	it("crossover and mutation keep the extra genes inside their bounds", () => {
		const gene = createDecisionGenome(false, true);
		const high = crossoverDecision(gene, gene, () => 1e9);
		expect(high).toMatchObject({
			bookImbalance: 0.95,
			tradeMultiple: 20,
			maFast: 10,
			maSlow: 50,
		});
		const low = crossoverDecision(gene, gene, () => -1e9);
		expect(low).toMatchObject({
			bookImbalance: 0.3,
			tradeMultiple: 2,
			maFast: 3,
			maSlow: 11,
		});
		const mutated = mutateDecision(gene, () => 0.3);
		expect(Number.isInteger(mutated.maFast)).toBe(true);
		expect(createDecisionGenome()).not.toHaveProperty("bookImbalance");
	});

	it("anchorBars only when anchored, kept by crossover and mutation", () => {
		expect(createDecisionGenome()).not.toHaveProperty("anchorBars");
		const anchored = createDecisionGenome(true);
		const child = crossoverDecision(anchored, anchored, (a) => a);
		expect(mutateDecision(child, () => 0.5).anchorBars).toBe(60);
	});

	it("a session without any event does not crash and never trades", () => {
		const backend = flatBackend({
			step: () => {
				throw new Error("must not decide");
			},
		});
		const out = evalPhase({
			genome: genomeOf(3),
			validationData: market(30),
			backendFactory: () => backend,
		});
		expect(out.trades).toBe(0);
		expect(out.episodePnl.every((pnl) => pnl === 0)).toBe(true);
	});

	it("counts executed trades, not decisions: an always-flat model has none", () => {
		const play = (traded: boolean) =>
			evalPhase({
				genome: genomeOf(1),
				validationData: market(30, [4, 20]),
				greedy: true,
				backendFactory: () =>
					flatBackend({
						step: () => ({
							reward: 0,
							action: 0,
							traded,
							state: new Float32Array(0),
						}),
					}),
			}).trades;
		expect(play(false)).toBe(0);
		expect(play(true)).toBe(2);
	});

	it("discounts by the bars elapsed between decisions", () => {
		const stored: { discount?: number }[] = [];
		const seen: (number | undefined)[] = [];
		const backend = flatBackend({
			step: (_input, barsSince) => {
				seen.push(barsSince);
				return { reward: 0, action: 0, state: new Float32Array(1) };
			},
			remember: (transition) => stored.push(transition),
		});
		trainPhase({
			backend,
			trainData: market(30, [3, 5, 20]),
			genome: genomeOf(1, 0.5),
		});
		expect(seen).toEqual([50, 2, 15]);
		// transitions are held one behind: the one from bar 3 to bar 5 is stored
		// when the one from 5 to 20 arrives, and the last is stored at close.
		expect(stored.map((t) => t.discount)).toEqual([0.5 ** 2, 0.5 ** 15]);
	});
});
