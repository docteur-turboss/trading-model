import type { CandleData } from "@trading-model/contracts/market-data.types";
import {
	ActivationType,
	NormalisationType,
} from "../../src/neural-network/type";

export const T0 = 1_700_000_000_000;

export const candle = (
	idx: number,
	open: number,
	close: number,
	volume = 1000,
	spread = 0
) =>
	({
		timestamp: T0 + idx * 60_000,
		closeTimestamp: T0 + idx * 60_000 + 59_999,
		open,
		high: Math.max(open, close) + spread,
		low: Math.min(open, close) - spread,
		close,
		volume,
	}) as unknown as CandleData;

export const waveCandles = (length: number, phase = 0) =>
	Array.from({ length }, (_, idx) => {
		const price = 100 + 8 * Math.sin(idx / 5 + phase) + idx / 20;
		const volume = 1000 + 300 * Math.cos(idx + phase);
		return candle(idx, price - 0.3, price, volume, 0.7);
	});

export const SIMULATOR = {
	initialCash: 1000,
	feeRate: 0.001,
	executionCostRate: 0.0005,
	tradeFraction: 0.1,
	observePosition: true,
};

/** One tanh hidden layer, with as many weights as the shape needs. */
export const mlp = (
	inputDim: number,
	outputDim: number,
	hidden: number,
	weight: (idx: number) => number
) => ({
	network: {
		inputDim,
		outputDim,
		hiddenLayers: [{ neurons: hidden, activation: ActivationType.Tanh }],
		normalization: NormalisationType.None,
	},
	weights: Float32Array.from(
		{ length: inputDim * hidden + hidden + hidden * outputDim + outputDim },
		(_, idx) => weight(idx)
	),
});

export const daySignals = (date: string, values: Record<string, number>) =>
	Object.entries(values).map(([metric, value]) => ({
		id: `${date}:${metric}`,
		assetId: "AAPL",
		dimension: "market",
		observedAt: `${date}T22:00:00Z`,
		payload: { metric, value, period: { start: date, end: date } },
	}));
