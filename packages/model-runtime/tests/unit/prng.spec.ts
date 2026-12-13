import { makePRNG } from "../../src/prng";

describe("makePRNG", () => {
	it("keeps the sequence of a seed (training reproducibility)", () => {
		const prng = makePRNG(42);
		expect([prng(), prng(), prng()]).toEqual([
			0.6011037519201636, 0.44829055899754167, 0.8524657934904099,
		]);
	});
});
