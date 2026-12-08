import { beforeEach, describe, expect, test } from "@jest/globals";
import { sampleGaussian } from "@trading-model/model-runtime/noise";
import { makePRNG } from "@trading-model/model-runtime/prng";
import { crossoverGenomes } from "../../../../src/domain/genetic-algorithm/crossover/genome-crossover";
import { createDefaultGenome } from "../../../../src/domain/genetic-algorithm/factory";
import {
	MaxBatchSize,
	MaxBufferSize,
} from "../../../../src/domain/genetic-algorithm/genome-rl/types";
import { mutateGenome } from "../../../../src/domain/genetic-algorithm/mutation/mutate";
import { mutateSelfAdaptiveParams } from "../../../../src/domain/genetic-algorithm/mutation/self-adaptive-mutation";

const plain = (g: unknown) => JSON.parse(JSON.stringify(g));

const std = (xs: number[]) => {
	const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
	return Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length);
};

/** Every numeric gene with the domain bounds enforced by the mutation operators. */
function expectInBounds(g: any): void {
	const { rl, mutation, network } = g;
	const within = (v: number, lo: number, hi = Number.POSITIVE_INFINITY) => {
		expect(Number.isFinite(v)).toBe(true);
		expect(v).toBeGreaterThanOrEqual(lo);
		expect(v).toBeLessThanOrEqual(hi);
	};
	within(rl.gamma, 0.8, 0.9999);
	within(rl.learningRate, 1e-6, 1e-1);
	within(rl.discretePolicy.epsilonStart, 0.1, 1);
	within(rl.discretePolicy.epsilonMin, 0.001, 0.2);
	within(rl.discretePolicy.epsilonDecay, 0.9, 0.9999);
	within(rl.replayBuffer.alphaPER, 0, 1);
	within(rl.replayBuffer.betaPER, 0, 1);
	within(rl.replayBuffer.bufferSize, 500, MaxBufferSize);
	within(rl.replayBuffer.batchSize, 1, MaxBatchSize);
	within(rl.horizon.maxEpisodeLength, 10);
	within(rl.horizon.nStepReturn, 1);
	within(rl.horizon.frameSkip, 1);
	within(rl.rewardShaping.scaleFactor, 0.01);
	expect(rl.rewardShaping.clipBounds.lo).toBeLessThan(
		rl.rewardShaping.clipBounds.hi
	);
	within(mutation.rates.sigma, 1e-5);
	within(mutation.rates.rate, 0.001, 0.5);
	for (const layer of network.hiddenLayers) {
		expect(Number.isInteger(layer.neurons)).toBe(true);
		within(layer.neurons, 1);
	}
}

function expectSameShape(g: any, like: any): void {
	expect(g.network.inputDim).toBe(like.network.inputDim);
	expect(g.network.outputDim).toBe(like.network.outputDim);
}

/** Seeded rng whose first draw is 0, so crossoverGenomes always crosses. */
function rngAlwaysCross(seed: number): () => number {
	const r = makePRNG(seed);
	let first = true;
	return () => {
		if (first) {
			first = false;
			return 0;
		}
		return r();
	};
}

const parent = () => createDefaultGenome("p1");

describe("Genetic Algorithm - Core Operators", () => {
	let baseGenome: any;

	beforeEach(() => {
		baseGenome = createDefaultGenome("base");
	});

	describe("Mutation", () => {
		test("returns a new genome that differs from the parent and leaves the parent untouched", () => {
			const before = plain(baseGenome);

			const mutated = mutateGenome(baseGenome, makePRNG(1));

			expect(mutated).not.toBe(baseGenome);
			expect(plain(mutated)).not.toEqual(before);
			expect(plain(baseGenome)).toEqual(before);
		});

		test("keeps every numeric gene within the domain bounds over 1000 mutations", () => {
			const rng = makePRNG(2);
			let g = baseGenome;
			for (let i = 0; i < 1000; i++) {
				g = mutateGenome(g, rng);
				expectInBounds(g);
				expectSameShape(g, baseGenome);
				expect(g.id).toBe(baseGenome.id);
			}
		});

		test("pulls out-of-range genes back inside the bounds, mutated or crossed", () => {
			baseGenome.rl.replayBuffer.bufferSize = 1e9;
			expectInBounds(
				crossoverGenomes(baseGenome, baseGenome, rngAlwaysCross(1))
			);
			baseGenome.rl.gamma = 0.999999;
			baseGenome.rl.learningRate = 5;
			expectInBounds(mutateGenome(baseGenome, makePRNG(42)));
		});

		test("spreads mutated genes with non-zero variance of the expected magnitude over 1000 seeded mutations", () => {
			const rng = makePRNG(11);
			const gammas: number[] = [];
			const logLrRatios: number[] = [];
			for (let i = 0; i < 1000; i++) {
				const m = mutateGenome(baseGenome, rng);
				gammas.push(m.rl.gamma);
				logLrRatios.push(
					Math.log(m.rl.learningRate / baseGenome.rl.learningRate)
				);
			}

			// gamma: Gaussian sigma 0.01 -> std ~0.01
			expect(std(gammas)).toBeGreaterThan(0.005);
			expect(std(gammas)).toBeLessThan(0.02);
			// learningRate: log-normal sigma 0.3 -> std of the log ~0.3
			expect(std(logLrRatios)).toBeGreaterThan(0.2);
			expect(std(logLrRatios)).toBeLessThan(0.4);
		});
	});

	describe("Self-adaptive mutation", () => {
		test("moves sigma by a Gaussian step of std 0.1*sigma", () => {
			const cfg = baseGenome.mutation;
			const sigma = cfg.rates.sigma;
			const out = mutateSelfAdaptiveParams(cfg, sigma, makePRNG(21));

			expect(out.rates.sigma - sigma).toBeCloseTo(
				sampleGaussian(makePRNG(21), sigma * 0.1)
			);
		});

		test("clamps rate to [0.001, 0.5], floors sigma at 1e-5 and keeps structural rates across 2000 generations", () => {
			const rng = makePRNG(22);
			let cfg = baseGenome.mutation;
			for (let gen = 0; gen < 2000; gen++) {
				cfg = mutateSelfAdaptiveParams(cfg, cfg.rates.sigma, rng);
				expect(cfg.rates.rate).toBeGreaterThanOrEqual(0.001);
				expect(cfg.rates.rate).toBeLessThanOrEqual(0.5);
				expect(cfg.rates.sigma).toBeGreaterThanOrEqual(1e-5);
			}
			expect(cfg.rates).not.toEqual(baseGenome.mutation.rates);
			expect(cfg.structural).toEqual(baseGenome.mutation.structural);
		});
	});

	describe("Crossover", () => {
		let parent1: any;
		let parent2: any;

		beforeEach(() => {
			parent1 = createDefaultGenome("p1");
			parent2 = mutateGenome(createDefaultGenome("p2"), makePRNG(99));
		});

		test("takes every scalar gene from one of the two parents, mixes both over 200 seeds and leaves the parents untouched", () => {
			const [p1, p2] = [plain(parent1), plain(parent2)];
			const scalars = (g: any): Record<string, unknown> => ({
				gamma: g.rl.gamma,
				learningRate: g.rl.learningRate,
				epsilonStart: g.rl.discretePolicy.epsilonStart,
				epsilonMin: g.rl.discretePolicy.epsilonMin,
				epsilonDecay: g.rl.discretePolicy.epsilonDecay,
				bufferSize: g.rl.replayBuffer.bufferSize,
				batchSize: g.rl.replayBuffer.batchSize,
				alphaPER: g.rl.replayBuffer.alphaPER,
				betaPER: g.rl.replayBuffer.betaPER,
				maxEpisodeLength: g.rl.horizon.maxEpisodeLength,
				scaleFactor: g.rl.rewardShaping.scaleFactor,
				sigma: g.mutation.rates.sigma,
				rate: g.mutation.rates.rate,
				normalization: g.network.normalization,
			});
			const a = scalars(parent1);
			const b = scalars(parent2);
			let mixed = 0;

			for (let seed = 0; seed < 200; seed++) {
				const child = crossoverGenomes(parent1, parent2, rngAlwaysCross(seed));
				expect(child.id).toBe(parent1.id);
				expectSameShape(child, parent1);
				const c = scalars(child);
				let usedA = false;
				let usedB = false;
				for (const k of Object.keys(a)) {
					expect([a[k], b[k]]).toContain(c[k]);
					if (a[k] !== b[k]) {
						usedA ||= c[k] === a[k];
						usedB ||= c[k] === b[k];
					}
				}
				if (usedA && usedB) {
					mixed++;
				}
			}
			expect(mixed).toBeGreaterThan(100);
			expect(plain(parent1)).toEqual(p1);
			expect(plain(parent2)).toEqual(p2);
		});

		test("takes hidden layers pairwise from the parents and bounds the layer count", () => {
			const extra = { ...parent2.network.hiddenLayers[0], neurons: 77 };
			const deep = {
				...parent2,
				network: {
					...parent2.network,
					hiddenLayers: [...parent2.network.hiddenLayers, extra],
				},
			};
			const minLen = parent1.network.hiddenLayers.length;
			const maxLen = deep.network.hiddenLayers.length;

			for (let seed = 0; seed < 100; seed++) {
				const layers = crossoverGenomes(parent1, deep, rngAlwaysCross(seed))
					.network.hiddenLayers;
				expect(layers.length).toBeGreaterThanOrEqual(minLen);
				expect(layers.length).toBeLessThanOrEqual(maxLen);
				for (let i = 0; i < minLen; i++) {
					expect([
						parent1.network.hiddenLayers[i].neurons,
						deep.network.hiddenLayers[i].neurons,
					]).toContain(layers[i].neurons);
				}
			}
		});

		test.each([
			["the crossover probability is not hit", () => 0.999, false],
			["both parents are identical", rngAlwaysCross(3), true],
		])("returns a copy of parent A when %s", (_name, rng, twin) => {
			const other = twin ? parent1 : parent2;

			const offspring = crossoverGenomes(parent1, other, rng);

			expect(offspring).not.toBe(parent1);
			expect(plain(offspring)).toEqual(plain(parent1));
		});
	});

	test.each([
		["mutation", (seed: number) => mutateGenome(parent(), makePRNG(seed))],
		[
			"crossover",
			(seed: number) =>
				crossoverGenomes(
					parent(),
					mutateGenome(parent(), makePRNG(99)),
					rngAlwaysCross(seed)
				),
		],
	])("%s depends on the seed only", (_name, run) => {
		expect(plain(run(7))).toEqual(plain(run(7)));
		expect(plain(run(8))).not.toEqual(plain(run(7)));
	});

	test("creates a deterministic default genome with in-bounds genes", () => {
		const genome = createDefaultGenome("default");

		expect(genome.id).toBe("default");
		expect(genome.generation).toBe(0);
		expect(genome.network.hiddenLayers.length).toBeGreaterThan(0);
		expect(plain(createDefaultGenome("default"))).toEqual(plain(genome));
		expectInBounds(genome);
	});

	test("mutates a network without hidden layers without inventing layers and keeps dims", () => {
		const simpleGenome = {
			...baseGenome,
			network: {
				...baseGenome.network,
				inputDim: 4,
				outputDim: 3,
				hiddenLayers: [],
			},
		};

		const mutated = mutateGenome(simpleGenome, () => 0.99);

		expect(mutated.network.hiddenLayers).toEqual([]);
		expectSameShape(mutated, simpleGenome);
	});
});
