import { describe, expect, it } from "@jest/globals";
import { EpisodeScores } from "@trading-model/model-runtime/episode-scores";
import { NormalizationStats } from "@trading-model/model-runtime/features/normalization-stats";
import { NumericRange } from "@trading-model/primitives/numeric-range";
import { RewardShaper } from "../../../../src/domain/genetic-algorithm/reward-shaping";
import { genomeWithRl } from "../../../support/ga-fixtures";

const shapingOf = (patch: Record<string, unknown>) =>
	genomeWithRl({
		rewardShaping: {
			clip: false,
			scale: false,
			normalize: false,
			sparse: false,
			...patch,
		},
	}).rl.rewardShaping;

describe("RewardShaper", () => {
	it("applies the scaleFactor gene before clipping", () => {
		const shaper = new RewardShaper(
			shapingOf({
				scale: true,
				scaleFactor: 0.5,
				clip: true,
				clipBounds: new NumericRange(-1, 1),
			})
		);

		expect([1, -2, 4, 0.1].map((raw) => shaper.shape(raw))).toEqual([
			0.5,
			-1,
			1,
			expect.closeTo(0.05),
		]);
	});

	it("clips with a plain { lo, hi } object, as after a JSON or worker round trip", () => {
		const shaper = new RewardShaper(
			shapingOf({ clip: true, clipBounds: { lo: -1, hi: 1 } })
		);

		expect([2, -2, 0.5].map((raw) => shaper.shape(raw))).toEqual([1, -1, 0.5]);
	});

	it("gives a sparse genome nothing per step and its shaped total at the end", () => {
		const shaper = new RewardShaper(shapingOf({ sparse: true }));

		expect([1, -2, 4, 0.5].map((raw) => shaper.shape(raw))).toEqual([
			0, 0, 0, 0,
		]);
		expect(shaper.episodeBonus()).toBe(3.5);
	});

	it("normalises with the running statistics when the gene is on", () => {
		const shaper = new RewardShaper(
			shapingOf({ normalize: true }),
			new NormalizationStats()
		);

		const shaped = [10, 20, 30].map((raw) => shaper.shape(raw));

		expect(Math.abs(shaped[2])).toBeLessThan(10);
		expect(shaper.episodeBonus()).toBe(0);
	});
});

describe("EpisodeScores.sortino", () => {
	it("takes the downside deviation over every score", () => {
		// downside deviation: sqrt((0 + 4 + 0 + 0) / 4) = 1
		expect(new EpisodeScores([4, -2, 2, 0]).sortino()).toBe(1);
	});
});
