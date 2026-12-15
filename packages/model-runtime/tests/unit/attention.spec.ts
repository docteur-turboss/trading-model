import { attentionForward, attentionParamCount } from "../../src/attention";

const HEADS = 2;
const DIM = 3;
const tokens0 = [
	[0.3, -0.5, 0.8],
	[-0.2, 0.4, 0.1],
	[0.9, 0.7, -0.6],
	[0.05, -0.3, 0.45],
];
const weights = Float64Array.from(
	{ length: attentionParamCount(HEADS, DIM) },
	(_, i) => Math.sin(i + 1) * 0.7
);
describe("attention", () => {
	it("does not depend on the order of the tokens", () => {
		const shuffled = [tokens0[2], tokens0[0], tokens0[3], tokens0[1]];
		const a = attentionForward(tokens0, weights, HEADS);
		const b = attentionForward(shuffled, weights, HEADS);
		for (const [idx, value] of b.entries()) {
			expect(value).toBeCloseTo(a[idx], 10);
		}
	});

	it("refuses mismatched weights and oversized groups", () => {
		expect(() =>
			attentionForward(tokens0, weights.subarray(1), HEADS)
		).toThrow();
		expect(() =>
			attentionForward(
				Array.from({ length: 101 }, () => [0, 0, 0]),
				weights,
				HEADS
			)
		).toThrow();
	});
});
