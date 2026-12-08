import { describe, expect, it } from "@jest/globals";
import { FeatureVector } from "@trading-model/model-runtime/feature-vector";
import { FEATURE_DIM } from "@trading-model/model-runtime/feature-vector-codec";
import { makePRNG } from "@trading-model/model-runtime/prng";
import { Price } from "@trading-model/primitives/primitives";
import { evalPhase } from "../../../../src/domain/genetic-algorithm/evaluation-phase";
import { lamarckianUpdate } from "../../../../src/domain/genetic-algorithm/evaluation-utils";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import type { MarketStep } from "../../../../src/domain/genetic-algorithm/genome";
import { mutateRL } from "../../../../src/domain/genetic-algorithm/genome-rl/mutation";
import {
	type BackendFactory,
	makeTradingAgentBackend,
} from "../../../../src/domain/genetic-algorithm/rl-backend";
import { trainPhase } from "../../../../src/domain/genetic-algorithm/training-phase";
import { type Genome, genomeWithRl } from "../../../support/ga-fixtures";

const BASE = createDefaultGenome("g0_0") as Genome;

/**
 * A falling market (30 % of the moves up) where feature 0 announces the next
 * move: buying on every bar loses, buying only before a rise earns.
 */
function fallingMarket(length: number, seed: number): MarketStep[] {
	const rng = makePRNG(seed);
	let price = 1000;
	return Array.from({ length }, () => {
		const move = rng() < 0.3 ? 1 : -1;
		const features = new Float32Array(FEATURE_DIM);
		features[0] = move;
		const step = {
			features: FeatureVector.fromFloat32Array(features),
			price: Price.of(price),
		};
		price += move;
		return step;
	});
}

const factory: BackendFactory = (genome) =>
	makeTradingAgentBackend(genome, makePRNG(7));

function train(genome: Genome, data: MarketStep[]): Genome {
	const backend = factory(genome);
	trainPhase({ backend, trainData: data, genome });
	return lamarckianUpdate(genome, backend);
}

function meanPnl(genome: Genome, validation: MarketStep[]): number {
	const { episodePnl } = evalPhase({
		genome,
		validationData: validation,
		backendFactory: factory,
	});
	return episodePnl.reduce((sum, pnl) => sum + pnl, 0) / episodePnl.length;
}

describe("the DQN learns from the market (CT3, ADR-0025)", () => {
	it.each([1, 3, 4])(
		"a trained genome beats the untrained one (market seed %i)",
		(seed) => {
			const validation = fallingMarket(100, seed + 10);

			const untrained = meanPnl(BASE, validation);
			const trained = meanPnl(
				train(BASE, fallingMarket(400, seed)),
				validation
			);

			expect(untrained).toBeLessThan(0);
			expect(trained).toBeGreaterThan(untrained);
		}
	);
});

describe("every RL gene changes what the agent learns", () => {
	const DATA = fallingMarket(120, 4);
	const baseline = train(BASE, DATA).trainedWeights as Float32Array;

	it.each<[string, Record<string, unknown>]>([
		["gamma", { gamma: 0.85 }],
		["learningRate", { learningRate: 0.01 }],
		["epsilonStart", { discretePolicy: { epsilonStart: 0.3 } }],
		["epsilonDecay", { discretePolicy: { epsilonDecay: 0.95 } }],
		["nStepReturn", { horizon: { nStepReturn: 3 } }],
		["frameSkip", { horizon: { frameSkip: 2 } }],
		["batchSize", { replayBuffer: { batchSize: 2 } }],
		["prioritized", { replayBuffer: { prioritized: true } }],
		["scale", { rewardShaping: { scale: true, scaleFactor: 0.1 } }],
		["sparse", { rewardShaping: { sparse: true } }],
	])("%s", (_gene, patch) => {
		const genome = genomeWithRl(patch, BASE);
		expect(train(genome, DATA).trainedWeights).not.toEqual(baseline);
	});
});

describe("the GA evolves the switches of the RL genome", () => {
	it.each([
		["rewardShaping", "clip"],
		["rewardShaping", "normalize"],
		["rewardShaping", "sparse"],
		["replayBuffer", "prioritized"],
	] as const)("%s.%s flips under mutation", (group, gene) => {
		const { rl } = createDefaultGenome("g0_0");
		const rng = makePRNG(3);
		const seen = new Set<boolean>();
		for (let round = 0; round < 200; round++) {
			const mutated = mutateRL({ rl, rng });
			seen.add((mutated[group] as unknown as Record<string, boolean>)[gene]);
		}

		expect(seen).toEqual(new Set([true, false]));
	});
});
