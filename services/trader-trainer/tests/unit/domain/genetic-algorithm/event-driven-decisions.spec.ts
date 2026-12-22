import { describe, expect, it } from "@jest/globals";
import { FeatureVector } from "@trading-model/model-runtime/feature-vector";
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
import { trainSteps } from "../../../../src/domain/genetic-algorithm/training-phase";
import {
	type Genome,
	genomeWithRl,
	stubBackend,
} from "../../../support/ga-fixtures";

/** `length` flat bars; the bars in `spikes` carry a volume of 9 deviations. */
const market = (length: number, spikes: number[] = []) =>
	Array.from({ length }, (_unused, index) => {
		const features = new FeatureVector(new Float32Array([0]));
		features.candle.volumeRatio = (spikes.includes(index) ? 9 : 0) as never;
		return { features, price: Price.of(100) };
	});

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

	it("crossover keeps the decision genes inside their bounds", () => {
		const { decision } = horizonOf(1) as never as {
			decision: Parameters<typeof crossoverDecision>[0];
		};
		const out = crossoverDecision(decision, decision, () => 1e9);
		expect(out.minGap).toBe(50);
		expect(out.priceMove).toBe(0.05);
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
		[
			...trainSteps({
				backend,
				trainData: market(30, [3, 5, 20]),
				genome: genomeOf(1, 0.5),
			}),
		];
		expect(seen).toEqual([50, 2, 15]);
		// transitions are held one behind: the one from bar 3 to bar 5 is stored
		// when the one from 5 to 20 arrives, and the last is stored at close.
		expect(stored.map((t) => t.discount)).toEqual([0.5 ** 2, 0.5 ** 15]);
	});
});
