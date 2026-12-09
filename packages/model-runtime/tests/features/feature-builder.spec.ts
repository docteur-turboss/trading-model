import { describe, expect, test } from "@jest/globals";
import type { CandleData } from "@trading-model/contracts/market-data.types";
import { FEATURE_DIM } from "../../src/feature-vector-codec";
import {
	buildFeatures,
	candleSteps,
	createCandleNorms,
} from "../../src/features/feature-builder";
import { NormalizationStats } from "../../src/features/normalization-stats";
import { candle } from "../fixtures";

function build(candles: CandleData[], close = new NormalizationStats()) {
	const norm = { candle: { ...createCandleNorms(), close } };
	const idx = candles.length - 1;
	return buildFeatures({ state: { candles, norm }, idx }).toFloat32Array();
}

const previous = candle(0, 100, 100);
const current = { ...candle(1, 102, 105), high: 110, low: 100 } as CandleData;

describe("buildFeatures", () => {
	test("returns Float32Array of correct dimension, bias last", () => {
		const f = build([previous, current]);

		expect(f).toBeInstanceOf(Float32Array);
		expect(f.length).toBe(FEATURE_DIM);
		expect(f[17]).toBe(1.0);
	});

	test("computes candle-derived features (indices 0-8)", () => {
		const f = build([previous, current]);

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

	test("pads the lookback (9-16) with zeros when history is short", () => {
		const f = build([previous, current]);

		expect([...f.slice(9, 17)]).toEqual(new Array(8).fill(0));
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
