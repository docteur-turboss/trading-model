import { beforeEach, describe, expect, it } from "@jest/globals";
import { EpisodeScores } from "@trading-model/model-runtime/episode-scores";
import { makePRNG } from "@trading-model/model-runtime/prng";
import type {
	Fitness,
	PositiveInt,
	Ratio,
} from "@trading-model/primitives/primitives";
import { DurationMs } from "@trading-model/primitives/primitives";
import {
	crossoverWeights,
	mutateWeights,
} from "../../../../src/domain/genetic-algorithm/evolution-engine";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import type { PopMember } from "../../../../src/domain/genetic-algorithm/genome";
import { selectParent } from "../../../../src/domain/genetic-algorithm/selection";

describe("EvolutionEngine", () => {
	let rng: () => number;

	beforeEach(() => {
		rng = makePRNG(9103);
	});

	describe("crossoverWeights", () => {
		it("should return a copy of wa when lengths differ", () => {
			const wa = new Float32Array([0.1, 0.2, 0.3]);
			const wb = new Float32Array([0.5, 0.6]);
			const result = crossoverWeights(wa, wb, rng);
			expect(result).toEqual(wa);
			expect(result).not.toBe(wa);
		});

		it.each([
			["parent a below 0.5", [0], [0.1, 0.2, 0.3]],
			["parent b from 0.5", [0.7], [0.4, 0.5, 0.6]],
			["both parents", [0.7, 0.3], [0.4, 0.2, 0.6]],
		])("should take weights from %s", (_name, draws, expected) => {
			let call = 0;
			const result = crossoverWeights(
				new Float32Array([0.1, 0.2, 0.3]),
				new Float32Array([0.4, 0.5, 0.6]),
				() => draws[call++ % draws.length]
			);
			expect(result).toEqual(new Float32Array(expected));
		});
	});

	describe("mutateWeights", () => {
		it("should return an unchanged copy when rate is 0", () => {
			const w = new Float32Array([0.1, 0.2, 0.3]);
			const result = mutateWeights({ weights: w, rate: 0, std: 0.1, rng });
			expect(result).toEqual(w);
			expect(result).not.toBe(w);
		});

		it("should mutate weights when rng < rate", () => {
			const result = mutateWeights({
				weights: new Float32Array([1, 1, 1]),
				rate: 0.6,
				std: 0.05,
				rng: () => 0.3,
			});
			expect(result).toHaveLength(3);
			expect(result.some((weight) => weight !== 1)).toBe(true);
		});
	});

	describe("selectParent", () => {
		const member = (id: string, fitness: number): PopMember => ({
			genome: createDefaultGenome(id, 1 as PositiveInt),
			fitness: fitness as Fitness,
			fitnessMeta: {
				episodesRun: 3 as PositiveInt,
				computeMs: DurationMs.of(100),
				efficiencyScore: fitness as Ratio,
				variance: 0,
				rawScores: new EpisodeScores([fitness]),
			},
		});

		it("should return a member of the population", () => {
			const population = [member("only", 10)];
			expect(selectParent(population, rng)).toBe(population[0].genome);
		});

		it("should pick a candidate with higher fitness over a lower one", () => {
			const population = [
				member("low", -100),
				member("high", 100),
				member("mid", 0),
			];
			let callCount = 0;
			const controlledRng = () => (++callCount === 2 ? 0.3334 : 0);
			expect(selectParent(population, controlledRng).id).toBe("high");
		});
	});
});
