import { makePRNG } from "../src/prng";

describe("makePRNG", () => {
	it("keeps the sequence of a seed (training reproducibility)", () => {
		const prng = makePRNG(42);
		expect([prng(), prng(), prng()]).toEqual([
			0.6011037519201636, 0.44829055899754167, 0.8524657934904099,
		]);
	});

	it("should return numbers between 0 and 1", () => {
		const prng = makePRNG(12345);
		for (let i = 0; i < 1000; i++) {
			const value = prng();
			expect(value).toBeGreaterThanOrEqual(0);
			expect(value).toBeLessThan(1);
		}
	});
});
