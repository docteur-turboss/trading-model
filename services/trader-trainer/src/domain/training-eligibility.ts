import type { CandleData } from "@trading-model/contracts/market-data.types";
import {
	contiguousCandles,
	hasEnoughTrainingData,
} from "./market-data/window-splitter";
import { DAILY_MAX_DATA_AGE_MS } from "./market-data-types";

interface WindowingSettings {
	validationSplit: number;
	walkForwardFolds: number;
	testSplit: number;
}

/** Contiguous candle count and whether it covers every training window. */
export function assessTrainingData(
	candles: readonly CandleData[],
	windowing: WindowingSettings
): { count: number; enough: boolean } {
	const count = contiguousCandles(candles).length;
	return {
		count,
		enough: hasEnoughTrainingData(
			count,
			windowing.validationSplit,
			windowing.walkForwardFolds,
			windowing.testSplit
		),
	};
}

/** A daily series changes once a day: it is not retrained before its next bar. */
export function isTrainedOnNewestBar(
	isDaily: boolean,
	trainedBar: number | undefined,
	lastClose: number | undefined
): boolean {
	return isDaily && trainedBar === lastClose;
}

/** Whether the newest candle closed recently enough (daily series have their own limit). */
export function isDataFresh(
	ageMs: number,
	isDaily: boolean,
	maxDataAgeMs: number
): boolean {
	return ageMs <= (isDaily ? DAILY_MAX_DATA_AGE_MS : maxDataAgeMs);
}
