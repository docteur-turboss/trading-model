import { describe, expect, it } from "@jest/globals";
import {
	TradingSymbol,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";
import { MarketDataBuffer } from "../../../src/domain/market-data-buffer";
import type { SymbolState } from "../../../src/domain/market-data-types";
import { validateTrainingPrerequisites } from "../../../src/domain/training-prerequisite-validator";
import { feedCandles, makeCandle } from "../../fixtures/market-data.fixture";

const BTC = TradingSymbol.of("BTCUSDT");
const WINDOWING = {
	validationSplit: 0.2,
	testSplit: 0.15,
	walkForwardFolds: 1,
};
const validate = (buffer: MarketDataBuffer, isTraining = false) =>
	validateTrainingPrerequisites(buffer, () => isTraining, BTC, WINDOWING);
const fed = (count: number) => {
	const buffer = new MarketDataBuffer();
	feedCandles(buffer, "BTCUSDT", count);
	return buffer;
};

describe("validateTrainingPrerequisites", () => {
	it("should build the windows from a strictly increasing candle series", () => {
		expect(validate(fed(130)).ok).toBe(true);
	});

	it("should refuse a series whose contiguous run is too short", () => {
		const buffer = new MarketDataBuffer();
		for (let i = 0; i < 100; i++) {
			buffer.addCandle(
				BTC,
				makeCandle({
					symbol: BTC,
					timestamp: UnixTimestamp.of(i * 120_000),
					closeTimestamp: UnixTimestamp.of(i * 120_000 + 59_999),
				})
			);
		}

		expect(validate(buffer).ok).toBe(false);
	});

	it("should refuse a series holding the same candle twice", () => {
		const buffer = fed(100);
		const state = buffer.getSymbolState(BTC) as SymbolState;
		// Writing the live state bypasses the ingestion dedup.
		(state.candles as SymbolState["candles"][number][]).push(
			state.candles[state.candles.length - 1]
		);

		const result = validate(buffer);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.error.message).toContain(
				"duplicated or out-of-order timestamps"
			);
		}
	});

	it("should refuse while a training is already running", () => {
		expect(validate(fed(1), true).ok).toBe(false);
	});
});
