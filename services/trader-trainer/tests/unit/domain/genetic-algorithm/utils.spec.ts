import { describe, expect, test } from "@jest/globals";
import { EpisodeScores } from "@trading-model/model-runtime/episode-scores";
import { NormalizationStats } from "@trading-model/model-runtime/features/normalization-stats";
import {
	clamp,
	makeGenomeId,
} from "../../../../src/domain/genetic-algorithm/utils";

describe("Utils - clamp", () => {
	test.each([
		[5, 5],
		[-5, 0],
		[15, 10],
	])("clamps %d into [0, 10] as %d", (value, expected) => {
		expect(clamp(value, 0, 10)).toBe(expected);
	});
});

describe("Utils - makeGenomeId", () => {
	test("should encode the generation and the index", () => {
		expect(makeGenomeId(3, 7)).toBe("g3_7");
	});
});

describe("NormalizationStats", () => {
	const statsOf = (...values: number[]) => {
		const stats = new NormalizationStats();
		for (const value of values) {
			stats.update(value);
		}
		return stats;
	};

	test("tracks the running mean and std", () => {
		expect(statsOf().getMean()).toBe(0);
		expect(statsOf().getStd()).toBe(0);
		expect(statsOf(42).getStd()).toBe(0);
		expect(statsOf(10, 20, 30).getMean()).toBe(20);
		expect(statsOf(10, 20).getStd()).toBeGreaterThan(0);
	});

	test("normalizes to finite values, 0 when std is below epsilon", () => {
		expect(Number.isFinite(statsOf(0, 10).normalize(5))).toBe(true);
		expect(Number.isFinite(statsOf(5).normalize(10))).toBe(true);
		expect(statsOf(100, 100, 100).normalize(100)).toBe(0);
	});
});

describe("EpisodeScores", () => {
	const of = (values: number[]) => new EpisodeScores(values);

	test("variance", () => {
		expect(of([]).variance()).toBe(0);
		expect(of([1]).variance()).toBe(0);
		expect(of([5, 5, 5]).variance()).toBe(0);
		expect(of([1, 2, 3, 4, 5]).variance()).toBe(2.5);
	});

	test("sharpe is 0 under 2 elements, bounded without dispersion", () => {
		expect(of([]).sharpe()).toBe(0);
		expect(of([1]).sharpe()).toBe(0);
		expect(of([5, 5, 5]).sharpe()).toBeCloseTo(10);
		expect(of([1, 2, 3]).sharpe()).toBeGreaterThan(0);
	});

	test.each([
		[[], 0],
		[[1, 2, 0, 3], 0],
		// cumulative: 3, -2, 0, -4, 6 -> peak 3, trough -4
		[[3, -5, 2, -4, 10], 7],
		// a loss on the first episode is a drawdown
		[[-5], 5],
		[[-5, -2], 7],
	])("maxDrawdown of %j is %d", (values, expected) => {
		expect(of(values).maxDrawdown()).toBe(expected);
	});

	test("calmar divides the mean by the max drawdown, bounded without one", () => {
		const scores = of([3, -5, 2, -4, 10]);
		expect(scores.calmar()).toBeCloseTo(scores.mean() / 7);
		expect(of([1, 2, 3]).calmar()).toBeCloseTo(10);
		expect(of([]).calmar()).toBe(0);
	});
});
