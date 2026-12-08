import { describe, expect, it } from "@jest/globals";
import { buyAndHoldSharpe } from "@trading-model/model-runtime/replay-metrics";
import {
	Price,
	TradingSymbol,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";
import { featureDriftScore } from "../../../src/domain/feature-drift";
import type { BaseSymbolState } from "../../../src/domain/market-data-types";
import { makeCandle } from "../../fixtures/market-data.fixture";

/** Model statistics of `close`: mean 100, std 2 (m2 8 over 3 values). */
const MODEL_NORM = { candle: { close: { count: 3, mean: 100, m2: 8 } } };

function stateWithCloses(closes: number[], timestamp = 1000): BaseSymbolState {
	return {
		candles: closes.map((close) =>
			makeCandle({
				symbol: TradingSymbol.of("BTCUSDT"),
				close: Price.of(close),
				timestamp: UnixTimestamp.of(timestamp),
			})
		),
	};
}

describe("featureDriftScore", () => {
	it.each([
		["follows the model statistics", [98, 100, 102], 0],
		["shifts, in model standard deviations", [104, 108], 3],
	])("scores a live mean that %s", (_label, closes, score) => {
		expect(featureDriftScore(stateWithCloses(closes), MODEL_NORM, 0)).toBe(
			score
		);
	});

	it("only reads the data received since the model", () => {
		const state = stateWithCloses([500], 10);
		state.candles.push(...stateWithCloses([102], 2000).candles);
		expect(featureDriftScore(state, MODEL_NORM, 1000)).toBe(1);
	});

	it("is undefined without live data since the model or without model std", () => {
		expect(
			featureDriftScore(stateWithCloses([104]), MODEL_NORM, 5000)
		).toBeUndefined();
		const flat = { candle: { close: { count: 3, mean: 100, m2: 0 } } };
		expect(featureDriftScore(stateWithCloses([104]), flat, 0)).toBeUndefined();
	});
});

describe("buyAndHoldSharpe", () => {
	it("is the Sharpe of the one-unit price changes over the bars", () => {
		const steps = [1, 2, 4, 5].map((price) => ({
			price: Price.of(price),
			features: [] as never,
		}));
		// Changes 1, 2, 1: mean 4/3, std sqrt(1/3); no timestamps, per bar.
		expect(buyAndHoldSharpe([steps])).toBeCloseTo(4 / 3 / Math.sqrt(1 / 3), 10);
	});
});
