import { describe, expect, test } from "@jest/globals";
import type { CandleData } from "@trading-model/contracts/market-data.types";
import {
	CandleInterval,
	MarketType,
	SourceType,
} from "@trading-model/contracts/market-data.types";
import {
	Price,
	TradingSymbol,
	UnixTimestamp,
	Volume,
} from "@trading-model/primitives/primitives";
import { FEATURE_DIM } from "../../src/feature-vector-codec";
import {
	buildFeatures,
	candleSteps,
	createCandleNorms,
} from "../../src/features/feature-builder";
import { NormalizationStats } from "../../src/features/normalization-stats";

function baseCandle(overrides?: Partial<CandleData>): CandleData {
	return {
		symbol: TradingSymbol.of("BTCUSDT"),
		source: SourceType.Binance,
		timestamp: UnixTimestamp.of(2000),
		market: MarketType.Crypto,
		open: Price.of(100),
		high: Price.of(110),
		low: Price.of(90),
		close: Price.of(105),
		volume: Volume.of(1000),
		interval: CandleInterval.Min1,
		closeTimestamp: UnixTimestamp.of(3000),
		...overrides,
	};
}

function build(candles: CandleData[], close = new NormalizationStats()) {
	const norm = { candle: { ...createCandleNorms(), close } };
	const idx = candles.length - 1;
	return buildFeatures({ state: { candles, norm }, idx }).toFloat32Array();
}

const previous = baseCandle({ close: Price.of(100) });
const current = baseCandle({
	open: Price.of(102),
	high: Price.of(110),
	low: Price.of(100),
});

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
			baseCandle({ close: Price.of(100 + i) })
		);
		const close = new NormalizationStats();
		for (const candle of candles) {
			close.update(candle.close);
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
			baseCandle({
				timestamp: UnixTimestamp.of(i),
				close: Price.of(100 + (i % 7)),
			})
		);

		expect(candleSteps(candles, 12)).toEqual(
			candleSteps(candles).filter((step) => step.timestamp >= 12)
		);
	});
});
