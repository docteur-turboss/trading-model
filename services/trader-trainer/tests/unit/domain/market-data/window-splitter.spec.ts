import { describe, expect, it, jest } from "@jest/globals";
import type { WindowSet } from "../../../../src/domain/genetic-algorithm/generation-types";
import type { MarketStep } from "../../../../src/domain/genetic-algorithm/genome-fitness";
import type { MarketDataContext } from "../../../../src/domain/market-data/market-data-context";
import {
	DEFAULT_VALIDATION_SPLIT,
	EMBARGO_STEPS,
	hasEnoughTrainingData,
	MIN_TRAINING_STEPS,
	WindowSplitter,
} from "../../../../src/domain/market-data/window-splitter";

/** Steps with strictly increasing timestamps 0..n-1 (timestamp == index). */
const makeSteps = (n: number): MarketStep[] =>
	Array.from({ length: n }, (_, i) => ({
		price: 1 as never,
		features: [] as never,
		timestamp: i,
	}));

const ts = (steps: MarketStep[]): number[] =>
	steps.map((s) => s.timestamp as number);

/** Deterministic LCG, no Math.random. */
const lcg = (seed: number) => () => {
	seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
	return seed / 2 ** 32;
};

/** Steps per fold below which walk-forward falls back to one split. */
const PER_FOLD = MIN_TRAINING_STEPS + EMBARGO_STEPS;

const splitter = () => new WindowSplitter(new Map());

/** Asserts invariants 1-4 of the walk-forward split for one input. */
function expectWalkForwardInvariants(n: number, folds: number): void {
	const steps = makeSteps(n);
	const windows = splitter().splitWalkForward(steps, folds);
	expect(windows).toHaveLength(folds - 1);
	let prevTrainLen = 0;
	let prevValEnd = -1;
	expect(new Set(windows.map((w) => w.id)).size).toBe(windows.length);
	for (const w of windows) {
		expect(w.id).toMatch(/^wf_window_/);
		const trainTs = ts(w.train);
		const valTs = ts(w.validation);
		expect(trainTs[0]).toBe(0);
		expect(Math.max(...trainTs)).toBeLessThan(Math.min(...valTs));
		expect(valTs[0]).toBe(trainTs[trainTs.length - 1] + 1 + EMBARGO_STEPS);
		if (prevValEnd >= 0) {
			expect(valTs[0]).toBe(prevValEnd + 1 + EMBARGO_STEPS);
		}
		expect(w.train.length).toBeGreaterThan(prevTrainLen);
		prevTrainLen = w.train.length;
		prevValEnd = valTs[valTs.length - 1];
	}
}

describe("WindowSplitter.splitWalkForward", () => {
	it.each([
		[100, 0],
		[100, 1],
		[PER_FOLD * 2 - 1, 2],
		[PER_FOLD * 4 - 1, 4],
	])("falls back to one default split (%i steps, folds=%i)", (n, folds) => {
		const w = splitter().splitWalkForward(makeSteps(n), folds);
		expect(w).toHaveLength(1);
		expect(w[0].id).toMatch(/^window_/);
		expect(w[0].train).toHaveLength(
			Math.floor(n * (1 - DEFAULT_VALIDATION_SPLIT))
		);
	});

	it.each([2, 4])("walks forward at PER_FOLD * folds (folds=%i)", (folds) => {
		expectWalkForwardInvariants(PER_FOLD * folds, folds);
	});

	it("holds invariants 1-4 over 200 seeded random lengths and fold counts", () => {
		const rnd = lcg(657);
		for (let i = 0; i < 200; i++) {
			const folds = 2 + Math.floor(rnd() * 19);
			const n = PER_FOLD * folds + Math.floor(rnd() * 300);
			expectWalkForwardInvariants(n, folds);
		}
	});

	it("leaves the last steps.length % folds steps out of every validation (documented behavior)", () => {
		const steps = makeSteps(PER_FOLD * 2 + 1); // 37: chunk 18
		const windows = splitter().splitWalkForward(steps, 2);
		const validated = new Set(windows.flatMap((w) => ts(w.validation)));
		expect(windows).toHaveLength(1);
		expect(ts(windows[0].validation)).toEqual(
			Array.from(
				{ length: 18 - EMBARGO_STEPS },
				(_, i) => 18 + EMBARGO_STEPS + i
			)
		);
		expect(validated.has(36)).toBe(false);
	});
});

const ctx = { symbol: "BTCUSDT" } as unknown as MarketDataContext;
const withSteps = (n: number) => {
	const s = splitter();
	jest.spyOn(s, "buildMarketSteps").mockReturnValue(makeSteps(n));
	return s;
};

describe("WindowSplitter.getAllWindows", () => {
	it.each([
		["walkForwardFolds >= 2", [0.2, 4], 3, undefined],
		["walkForwardFolds 1", [0.2, 1], 1, 81],
		["the context only (default split, one fold)", [], 1, 86],
	])("returns the windows for %s", (_label, args, count, trainLength) => {
		const r = withSteps(120).getAllWindows(ctx, ...args)!;
		expect(r).toHaveLength(count);
		if (trainLength) {
			expect(r[0].train).toHaveLength(trainLength);
		}
	});

	it("returns null with fewer than MIN_TRAINING_STEPS steps", () => {
		expect(
			withSteps(MIN_TRAINING_STEPS - 1).getAllWindows(ctx, 0.2, 3)
		).toBeNull();
	});
});

describe("train | validation | test split (issue #885)", () => {
	it("cuts three disjoint segments in time order, an embargo between each", () => {
		const ws = withSteps(200).getAllWindows(
			ctx,
			0.15,
			1,
			0.15
		)![0] as Required<WindowSet>;
		expect(ws.test).toHaveLength(30 - EMBARGO_STEPS);
		const all = [...ts(ws.train), ...ts(ws.validation), ...ts(ws.test)];
		expect(all).toHaveLength(200 - 2 * EMBARGO_STEPS);
		expect(all).toEqual([...all].sort((a, b) => a - b));
		const last = (steps: MarketStep[]) => ts(steps)[steps.length - 1];
		expect(ts(ws.validation)[0] - last(ws.train)).toBe(EMBARGO_STEPS + 1);
		expect(ts(ws.test)[0] - last(ws.validation)).toBe(EMBARGO_STEPS + 1);
		for (const seg of [ws.train, ws.validation, ws.test]) {
			expect(seg.length).toBeGreaterThanOrEqual(MIN_TRAINING_STEPS);
		}
	});

	it("never lets train or validation reach a test timestamp, in walk-forward too", () => {
		const sets = withSteps(200).getAllWindows(
			ctx,
			0.15,
			4,
			0.15
		) as Required<WindowSet>[];
		for (const ws of sets) {
			const firstTest = Math.min(...ts(ws.test));
			expect(Math.max(...ts(ws.train), ...ts(ws.validation))).toBeLessThan(
				firstTest
			);
		}
	});

	it("returns null when the test segment would be under MIN_TRAINING_STEPS", () => {
		expect(withSteps(40).getAllWindows(ctx, 0.15, 1, 0.1)).toBeNull();
	});
});

describe("hasEnoughTrainingData", () => {
	// [candles, validationSplit, folds, testSplit, expected]
	it.each([
		[60, 0.2, 1, 0.15, false],
		// 99 steps: test 15 = 7 after the embargo.
		[100, 0.2, 1, 0.15, false],
		// 119 steps: test 18 = 10, rest 101, train 80, validation 21 = 13.
		[120, 0.2, 1, 0.15, true],
		// 29 steps: test 15, rest 14, train 11, validation 3.
		[30, 0.2, 1, 0.5, false],
		// 499 steps (default buffer): 75 test, 64 validation, 360 train.
		[500, 0.15, 1, 0.15, true],
		// 60 steps: test 9 < 10.
		[61, 0.15, 1, 0.15, false],
		// 70 steps: test 11, rest 59, validation 9 < 10.
		[71, 0.15, 1, 0.15, false],
		// Walk-forward ignores the configured validation split.
		[PER_FOLD * 5 * 2 + 1, 0.99, 5, undefined, true],
		[140, 0.99, 5, undefined, true],
		[61, 0.99, 5, undefined, false],
	])(
		"%i candles, split %d, %i folds, test %s: %s",
		(candles, split, folds, test, expected) => {
			expect(hasEnoughTrainingData(candles, split, folds, test)).toBe(expected);
		}
	);
});
