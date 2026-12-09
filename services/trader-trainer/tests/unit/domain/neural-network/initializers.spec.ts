import { describe, expect, test } from "@jest/globals";
import { makePRNG } from "@trading-model/model-runtime/prng";
import { INITIALIZERS } from "../../../../src/domain/neural-network/initializers";

describe("Initializers", () => {
	test("zeros should return 0", () => {
		expect(INITIALIZERS.zeros.initialize({ fanIn: 5, fanOut: 3 })).toBe(0);
	});

	test.each(["he", "leCun"] as const)(
		"%s should default to Math.random",
		(type) => {
			const result = INITIALIZERS[type].initialize({ fanIn: 10, fanOut: 5 });
			expect(Number.isFinite(result)).toBe(true);
		}
	);

	test.each([
		["xavier", { fanIn: 10, fanOut: 5 }],
		["random", { fanIn: 0, fanOut: 0 }],
	] as const)("%s should return a number in [-1, 1]", (type, fans) => {
		for (let i = 0; i < 100; i++) {
			const result = INITIALIZERS[type].initialize(fans);
			expect(result).toBeGreaterThanOrEqual(-1);
			expect(result).toBeLessThanOrEqual(1);
		}
	});

	test.each(["random", "xavier", "he", "leCun"] as const)(
		"%s should be reproducible with a seeded rng",
		(type) => {
			const draw = (seed: number) => {
				const rng = makePRNG(seed);
				return Array.from({ length: 10 }, () =>
					INITIALIZERS[type].initialize({ fanIn: 10, fanOut: 5 }, rng)
				);
			};

			expect(draw(7).every(Number.isFinite)).toBe(true);
			expect(draw(7)).toEqual(draw(7));
			expect(draw(7)).not.toEqual(draw(8));
		}
	);
});
