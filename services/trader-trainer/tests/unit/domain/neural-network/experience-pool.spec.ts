import { afterEach, describe, expect, it, jest } from "@jest/globals";
import {
	type Experience,
	ExperienceKind,
} from "@trading-model/model-runtime/neural-network/type";
import { makePRNG } from "@trading-model/model-runtime/prng";
import {
	createExperiencePool,
	createPrioritizedExperiencePool,
	type PerConfig,
} from "../../../../src/domain/neural-network/experience-pool";

function makeExperience(value: number): Experience {
	return {
		kind: ExperienceKind.QLearning,
		input: new Float32Array([value]),
		output: new Float32Array([value]),
		reward: value,
		nextState: new Float32Array([value]),
		done: false,
		action: 0,
	} as Experience;
}

const PER = { prioritized: true, alpha: 0.6, beta: 0.4, betaAnneal: false };

function fill<T extends { add(exp: Experience): unknown }>(
	pool: T,
	count: number
): Experience[] {
	const added = Array.from({ length: count }, (_, i) => makeExperience(i));
	for (const exp of added) {
		pool.add(exp);
	}
	return added;
}

describe("createExperiencePool", () => {
	afterEach(() => {
		jest.restoreAllMocks();
	});

	describe("uniform", () => {
		it("should evict the oldest experience once the max size is exceeded", () => {
			const pool = createExperiencePool(2);
			const first = makeExperience(1);
			pool.add(first);
			pool.add(makeExperience(2));
			pool.add(makeExperience(3));

			expect(pool.getPoolSize()).toBe(2);
			expect(new Set(pool.samplePool(2))).not.toContain(first);
		});

		it("should sample a batch without exceeding the pool", () => {
			const pool = createExperiencePool(10);
			fill(pool, 5);

			expect(pool.samplePool(3)).toHaveLength(3);
			expect(() => pool.samplePool(6)).toThrow(/exceeds pool size/);
		});

		it("should sample distinct live experiences after eviction", () => {
			const pool = createExperiencePool(4, undefined, makePRNG(7));
			const live = fill(pool, 9).slice(5);

			const batch = pool.samplePool(4);

			expect(new Set(batch).size).toBe(4);
			expect(batch.every((exp) => live.includes(exp))).toBe(true);
		});

		it("should clear the pool", () => {
			const pool = createExperiencePool(10);
			fill(pool, 2);

			pool.clearPool();
			expect(pool.getPoolSize()).toBe(0);
		});
	});

	describe("prioritized", () => {
		const ALPHA = 0.6;
		const TD_ERRORS = [1, 2, 3, 4];

		function makePerPool(overrides: Partial<PerConfig> = {}, seed = 7) {
			const pool = createPrioritizedExperiencePool(
				100,
				{ alpha: ALPHA, beta: 0.4, betaAnneal: false, ...overrides },
				makePRNG(seed)
			);
			fill(pool, TD_ERRORS.length);
			const ids = [0, 1, 2, 3];
			pool.updatePriorities(ids, TD_ERRORS);
			return { pool, ids };
		}

		/** w_i = (N·P(i))^-β normalised by the least likely experience (δ = 1). */
		function expectedWeight(id: number, beta: number): number {
			const ratio = (TD_ERRORS[id] + 1e-6) / (1 + 1e-6);
			return ratio ** (-ALPHA * beta);
		}

		it("should return an empty sample from an empty pool", () => {
			const pool = createPrioritizedExperiencePool(10, PER, makePRNG(1));

			expect(pool.sampleWithWeights(3)).toEqual({
				experiences: [],
				ids: [],
				weights: new Float32Array(0),
			});
			expect(pool.samplePool(2)).toEqual([]);
		});

		it("should draw a full batch with replacement, even beyond the pool size", () => {
			const pool = createExperiencePool(10, PER, makePRNG(1));
			pool.add(makeExperience(1));
			pool.add(makeExperience(2));

			expect(pool.samplePool(5)).toHaveLength(5);
		});

		it("should pick exactly what a linear scan of the running sums picks", () => {
			const { pool } = makePerPool({}, 11);
			const rolls = makePRNG(11);
			const scaled = TD_ERRORS.map((err) => (Math.abs(err) + 1e-6) ** ALPHA);
			const total = scaled.reduce((acc, val) => acc + val, 0);
			const linearPick = () => {
				const roll = rolls() * total;
				let cumulative = 0;
				for (let idx = 0; idx < scaled.length; idx++) {
					cumulative += scaled[idx];
					if (roll < cumulative) {
						return idx;
					}
				}
				return scaled.length - 1;
			};

			const { ids } = pool.sampleWithWeights(1000);

			expect(ids).toEqual(Array.from({ length: 1000 }, linearPick));
		});

		// Without updatePriorities every priority is the initial one.
		it.each([
			[
				"every priority is the initial one",
				() => {
					const pool = createPrioritizedExperiencePool(100, PER, makePRNG(5));
					fill(pool, 4);
					return pool;
				},
			],
			["α is 0", () => makePerPool({ alpha: 0 }).pool],
		])("should sample uniformly when %s", (_name, makePool) => {
			const { ids, weights } = makePool().sampleWithWeights(10_000);

			for (const id of [0, 1, 2, 3]) {
				const freq = ids.filter((drawn) => drawn === id).length / ids.length;
				// ±3σ of a binomial proportion over 10 000 draws is below 0.014.
				expect(Math.abs(freq - 0.25)).toBeLessThan(0.015);
			}
			expect([...weights].every((weight) => weight === 1)).toBe(true);
		});

		it.each([
			["positive", TD_ERRORS],
			["negative (|δ|)", [-1, -2, -3, -4]],
		])(
			"should return exact importance-sampling weights for %s TD errors",
			(_sign, errors) => {
				const { pool, ids } = makePerPool();
				pool.updatePriorities(ids, errors);

				const sample = pool.sampleWithWeights(50);

				expect(new Set(sample.ids).size).toBe(4);
				sample.ids.forEach((id, idx) => {
					expect(sample.weights[idx]).toBeCloseTo(expectedWeight(id, 0.4), 6);
					expect(sample.experiences[idx].input[0]).toBe(id);
				});
				expect(Math.max(...sample.weights)).toBeCloseTo(1, 6);
			}
		);

		it.each([
			[false, 0.4],
			[true, 0.4001],
		])(
			"with betaAnneal %p should weigh the second sample with beta %p",
			(betaAnneal, beta) => {
				const { pool } = makePerPool({ betaAnneal });
				pool.sampleWithWeights(1);

				const { ids, weights } = pool.sampleWithWeights(20);

				expect(weights[0]).toBeCloseTo(expectedWeight(ids[0], beta), 6);
			}
		);

		it("should keep a zero TD error sampleable through ε", () => {
			const pool = createPrioritizedExperiencePool(10, PER, makePRNG(2));
			pool.add(makeExperience(0));
			pool.add(makeExperience(1));
			pool.updatePriorities([0, 1], [0, 0]);

			const { ids } = pool.sampleWithWeights(1_000);

			expect(new Set(ids)).toEqual(new Set([0, 1]));
		});

		it("should give new experiences the highest priority seen so far", () => {
			const { pool } = makePerPool();
			pool.add(makeExperience(4));

			const { ids, weights } = pool.sampleWithWeights(200);

			const weightOf = (id: number) => weights[ids.indexOf(id)];
			expect(weightOf(4)).toBeCloseTo(weightOf(3), 6);
		});

		it("should ignore unknown ids and reject mismatched TD errors", () => {
			const { pool } = makePerPool();

			expect(() => pool.updatePriorities([99], [5])).not.toThrow();
			expect(() => pool.updatePriorities([0, 1], [1])).toThrow(/2 experiences/);
		});

		it("should forget the priority of evicted experiences", () => {
			const pool = createPrioritizedExperiencePool(2, PER, makePRNG(3));
			const evicted = makeExperience(0);
			pool.add(evicted);
			pool.add(makeExperience(1));
			pool.updatePriorities([0, 1], [100, 100]);
			pool.add(makeExperience(2));
			pool.add(makeExperience(3));

			const { ids, weights } = pool.sampleWithWeights(100);

			expect(new Set(ids)).toEqual(new Set([2, 3]));
			expect([...weights].every((weight) => weight === 1)).toBe(true);
		});

		it("should keep sampling live experiences once a non-power-of-two pool wrapped", () => {
			const pool = createPrioritizedExperiencePool(3, PER, makePRNG(5));
			const added = fill(pool, 5);
			pool.updatePriorities([2, 3, 4], [1, 5, 50]);

			const { experiences, ids } = pool.sampleWithWeights(200);

			expect(new Set(ids)).toEqual(new Set([2, 3, 4]));
			expect(experiences.every((exp, i) => exp === added[ids[i]])).toBe(true);
		});

		it("should reset priorities on clear", () => {
			const { pool } = makePerPool();

			pool.clearPool();
			pool.add(makeExperience(0));
			pool.add(makeExperience(1));

			const { weights } = pool.sampleWithWeights(10);
			expect(pool.getPoolSize()).toBe(2);
			expect([...weights].every((weight) => weight === 1)).toBe(true);
		});
	});

	describe("seeded rng", () => {
		function sampleRewards(perConfig: typeof PER | undefined, seed: number) {
			const pool = createExperiencePool(10, perConfig, makePRNG(seed));
			fill(pool, 6);
			return Array.from({ length: 5 }, () =>
				pool.samplePool(3).map((exp) => (exp as { reward: number }).reward)
			);
		}

		it.each([
			["uniform", undefined],
			["prioritized", PER],
		])("should replay the same %s samples for the same seed", (_name, per) => {
			expect(sampleRewards(per, 42)).toEqual(sampleRewards(per, 42));
			expect(sampleRewards(per, 42)).not.toEqual(sampleRewards(per, 43));
		});

		it("should draw from the injected rng instead of Math.random", () => {
			const spy = jest.spyOn(Math, "random");
			sampleRewards(undefined, 42);
			sampleRewards(PER, 42);

			expect(spy).not.toHaveBeenCalled();
		});
	});
});
