import { describe, expect, test } from "@jest/globals";
import type { CandleData } from "@trading-model/contracts/market-data.types";
import { FEATURE_DIM } from "../../../src/feature-vector-codec";
import {
	buildFeatures,
	candleSteps,
	createCandleNorms,
	savedCandleNorms,
	updateCandleNorms,
} from "../../../src/features/feature-builder";
import { NormalizationStats } from "../../../src/features/normalization-stats";
import { makePRNG } from "../../../src/prng";
import { candle } from "../fixtures";

function build(candles: CandleData[], close = new NormalizationStats()) {
	const norm = { candle: { ...createCandleNorms(), close } };
	const idx = candles.length - 1;
	return buildFeatures({ state: { candles, norm }, idx }).toFloat32Array();
}

const previous = candle(0, 100, 100);
const current = { ...candle(1, 102, 105), high: 110, low: 100 } as CandleData;

describe("buildFeatures", () => {
	test("computes candle features (0-8), zero-pads a short lookback (9-16), bias last", () => {
		const f = build([previous, current]);

		expect(f.length).toBe(FEATURE_DIM);
		expect(f[17]).toBe(1.0);
		expect([...f.slice(9, 17)]).toEqual(new Array(8).fill(0));
		expect(f[0]).toBe(0);
		expect(f[1]).toBe(0);
		expect(f[2]).toBeCloseTo((105 - 100) / 100, 5);
		expect(f[3]).toBeCloseTo((105 - 102) / (110 - 100), 5);
		expect(f[4]).toBeCloseTo((110 - 100) / 105, 5);
		expect(f[8]).toBe(0);
	});

	test("handles idx=0 (no prev candle)", () => {
		expect(build([current])[2]).toBe(0);
	});

	test("fills lookback with up to 8 preceding closes", () => {
		const candles = Array.from({ length: 10 }, (_, i) =>
			candle(i, 100 + i, 100 + i)
		);
		const close = new NormalizationStats();
		for (const bar of candles) {
			close.update(bar.close);
		}

		const f = build(candles, close);

		for (let j = 1; j <= 8; j++) {
			expect(f[8 + j]).toBeCloseTo(close.normalize(100 + j), 5);
		}
	});
});

describe("candleSteps", () => {
	test("`from` drops the earlier steps and leaves the later ones unchanged", () => {
		const candles = Array.from({ length: 20 }, (_, i) =>
			candle(i, 100, 100 + (i % 7))
		);
		const from = candles[12].timestamp;

		expect(candleSteps(candles, from)).toEqual(
			candleSteps(candles).filter((step) => step.timestamp >= from)
		);
	});
});

describe("train/serve parity (issue #5097)", () => {
	const random = makePRNG(7);
	let close = 100;
	// TRAINER_DATA_WINDOW bars, served on DECISION_WINDOW_BARS.
	const training = Array.from({ length: 145_000 }, (_, i) => {
		const open = close;
		close = open * (1 + (random() - 0.5) * 0.01);
		return candle(i, open, close, 1000 + random() * 500, 0.1);
	});
	const trainingNorms = createCandleNorms();
	for (const bar of training) {
		updateCandleNorms(trainingNorms, bar);
	}
	// The manifest `normalization`, as the trainer writes it.
	const manifest = JSON.parse(JSON.stringify({ candle: trainingNorms }));
	const lastFeatures = (steps: ReturnType<typeof candleSteps>) =>
		steps[steps.length - 1].features.toFloat32Array();
	const gap = (a: Float32Array, b: Float32Array) =>
		Math.max(...a.map((value, i) => Math.abs(value - b[i])));
	const trained = lastFeatures(candleSteps(training));
	const window = training.slice(-500);

	test("a 500-bar decision window gives the last training bar its training features", () => {
		const served = candleSteps(window, undefined, savedCandleNorms(manifest));

		expect(gap(lastFeatures(served), trained)).toBeLessThan(0.01);
		expect(gap(lastFeatures(candleSteps(window)), trained)).toBeGreaterThan(1);
	});

	test("a manifest without candle statistics normalises on the window", () => {
		expect(candleSteps(window, undefined, savedCandleNorms({}))).toEqual(
			candleSteps(window)
		);
	});
});
