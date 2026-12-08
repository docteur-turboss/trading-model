import { describe, expect, it } from "@jest/globals";
import type { CandleData } from "@trading-model/contracts/market-data.types";
import { FEATURE_DIM } from "../src/feature-vector-codec";
import { ActivationType, NormalisationType } from "../src/neural-network/type";
import type { PolicyGenome } from "../src/replay";
import {
	allocatorInputDim,
	clipAllocation,
	managerInputDim,
	type PoolingMode,
	poolSignals,
	replaySectors,
	sectorDecision,
	toAssetSignal,
} from "../src/sector-replay";

const WIDTH = 5;
const T0 = 1_700_000_000_000;
const candlesOf = (phase: number): CandleData[] =>
	Array.from({ length: 300 }, (_, idx) => {
		const price = 100 + 8 * Math.sin(idx / 5 + phase) + idx / 20;
		return {
			timestamp: T0 + idx * 60_000,
			closeTimestamp: T0 + idx * 60_000 + 59_999,
			open: price - 0.3,
			high: price + 1,
			low: price - 1,
			close: price,
			volume: 1000 + 300 * Math.cos(idx + phase),
		} as unknown as CandleData;
	});
const SIMULATOR = {
	initialCash: 1000,
	feeRate: 0.001,
	executionCostRate: 0.0005,
	tradeFraction: 0.1,
	observePosition: false,
};

function network(inputDim: number, outputDim: number, seed: number) {
	const hidden = 3;
	const genome = {
		network: {
			inputDim,
			outputDim,
			hiddenLayers: [{ neurons: hidden, activation: ActivationType.Tanh }],
			normalization: NormalisationType.None,
		},
		rl: { horizon: { frameSkip: 1 } },
	} as PolicyGenome;
	const size = inputDim * hidden + hidden + hidden * outputDim + outputDim;
	return {
		genome,
		weights: Float32Array.from({ length: size }, (_, idx) =>
			Math.sin(idx * 1.3 + seed)
		),
	};
}

const replaySector = ({
	assets,
	manager,
	pooling,
	...rest
}: {
	assets: Parameters<typeof replaySectors>[0]["sectors"][number]["assets"];
	manager: ReturnType<typeof network>;
	pooling: PoolingMode;
	testFrom: number;
	simulator: typeof SIMULATOR;
}) => replaySectors({ sectors: [{ assets, manager, pooling }], ...rest });

const run = (pooling: PoolingMode, assets = 3) =>
	replaySector({
		assets: Array.from({ length: assets }, (_, idx) => ({
			symbol: `A${idx}`,
			// Different class counts: the narrower signals are padded.
			analyst: network(FEATURE_DIM, WIDTH - idx, idx),
			candles: candlesOf(idx),
		})),
		manager: network(managerInputDim(WIDTH, pooling), 2, 9),
		pooling,
		testFrom: T0 + 60 * 60_000,
		simulator: SIMULATOR,
	});

describe("sector replay (ADR-0076 step 4)", () => {
	it("makes a padded distribution of the classes and pools mean and max", () => {
		const a = toAssetSignal([5, -5, -5], 5);
		const b = toAssetSignal([0, 0, 0, 0, 0]);
		expect(a).toHaveLength(5);
		expect(a[0]).toBeGreaterThan(0.99);
		expect(a.slice(3)).toEqual([0, 0]);
		expect(b).toEqual([0.2, 0.2, 0.2, 0.2, 0.2]);
		const mean = poolSignals([a, b], "mean");
		const both = poolSignals([a, b], "mean+max");
		expect(mean[4]).toBeCloseTo(0.1, 10);
		expect(both).toHaveLength(managerInputDim(5, "mean+max") - 5);
		expect(both[5]).toBe(a[0]);
		expect(() => toAssetSignal([1])).toThrow("2 to 1 classes");
		expect(() => toAssetSignal([1, 2, 3], 2)).toThrow("2 to 2 classes");
	});

	it("gives weights summing to 1 and an exposure in (0, 1)", () => {
		const { weights, exposure } = sectorDecision([
			[2, 0],
			[0, 1],
			[-1, -1],
		]);
		expect(weights.reduce((sum, w) => sum + w, 0)).toBeCloseTo(1, 10);
		expect(weights[0]).toBeGreaterThan(weights[2]);
		expect(exposure).toBeGreaterThan(0);
		expect(exposure).toBeLessThan(1);
	});

	it.each(["mean", "mean+max"] as const)(
		"replays deterministically and pays costs (%s)",
		(pooling) => {
			const ratios = run(pooling);
			expect(ratios.feesPaid).toBeGreaterThan(0);
			expect(run(pooling)).toEqual(ratios);
		}
	);

	it("computes the ratios on the bar-by-bar PnL changes, costs included", () => {
		const bars = [
			[100, 100],
			[100, 100],
			[100, 110],
			[110, 120],
		].map(
			([open, close], idx) =>
				({
					timestamp: T0 + idx * 60_000,
					closeTimestamp: T0 + idx * 60_000 + 59_999,
					open,
					high: Math.max(open, close),
					low: Math.min(open, close),
					close,
					volume: 1000,
				}) as unknown as CandleData
		);
		// Zero weights: one asset, held at half the equity.
		const idle = (inputDim: number, outputDim: number) => {
			const net = network(inputDim, outputDim, 0);
			return { ...net, weights: net.weights.fill(0) };
		};
		const ratios = replaySector({
			assets: [
				{
					symbol: "A0",
					analyst: idle(FEATURE_DIM, WIDTH),
					candles: bars,
				},
			],
			manager: idle(managerInputDim(WIDTH, "mean"), 2),
			pooling: "mean",
			testFrom: T0 + 60_000,
			simulator: {
				...SIMULATOR,
				feeRate: 0.01,
				executionCostRate: 0,
				maxExposureFraction: 1,
			} as typeof SIMULATOR,
		});
		// Buys 5 at 100 (fee 5), sells 0.25 at 110 (fee 0.275), marks at 120:
		// changes -5, 49.725, 47.5, summing to the final PnL 92.225.
		const perYear = (365.25 * 24 * 3_600_000) / 60_000;
		const mean = 92.225 / 3;
		const std = Math.sqrt(
			((-5 - mean) ** 2 + (49.725 - mean) ** 2 + (47.5 - mean) ** 2) / 2
		);
		expect(ratios.feesPaid).toBeCloseTo(5.275, 6);
		expect(ratios.sharpe / Math.sqrt(perYear)).toBeCloseTo(mean / std, 6);
		// mean / downside deviation exceeds 10, the floor of `EpisodeScores`.
		expect(ratios.sortino / Math.sqrt(perYear)).toBeCloseTo(10, 6);
		// Annualised mean / drawdown 5 is in millions: clamped.
		expect(ratios.calmar).toBe(100);
	});

	it("refuses a manager that does not fit the pooling mode, or assets sharing no bar", () => {
		const assets = [
			{
				symbol: "A0",
				analyst: network(FEATURE_DIM, WIDTH, 0),
				candles: candlesOf(0),
			},
		];
		const base = {
			assets,
			pooling: "mean" as const,
			testFrom: T0,
			simulator: SIMULATOR,
		};
		expect(() => replaySector({ ...base, manager: network(15, 2, 0) })).toThrow(
			"pooling mode"
		);
		expect(() =>
			replaySector({
				...base,
				manager: network(10, 2, 0),
				testFrom: T0 + 1e9,
			})
		).toThrow("fewer than 2 bars");
	});

	it("refuses a non-finite allocator output or a limit outside [0, 1]", () => {
		const limits = { maxExposureFraction: 0.5, maxConcentration: 0.3 };
		for (const out of [
			[Number.NaN, 0, 0],
			[Number.POSITIVE_INFINITY, 0, 0],
		]) {
			expect(() => clipAllocation(out, limits)).toThrow("not finite");
		}
		expect(() =>
			clipAllocation([0, 0, 0], { ...limits, maxConcentration: -1 })
		).toThrow("not finite");
		expect(() =>
			clipAllocation([0, 0, 0], { ...limits, maxExposureFraction: Number.NaN })
		).toThrow("not finite");
	});

	it("clips any allocator output to the concentration and exposure limits", () => {
		const limits = { maxExposureFraction: 0.5, maxConcentration: 0.3 };
		for (const out of [
			[50, -50, -50, -50],
			[0, 0, 0, 0],
			[-9, -9, -9, 40],
		]) {
			const shares = clipAllocation(out, limits);
			expect(Math.max(...shares)).toBeLessThanOrEqual(0.3 + 1e-12);
			expect(shares.reduce((sum, w) => sum + w, 0)).toBeLessThanOrEqual(
				0.5 + 1e-12
			);
		}
	});

	it("replays two sectors under an allocator, and refuses several without one", () => {
		const sector = (name: string, phase: number, width: number) => ({
			assets: [0, 1].map((idx) => ({
				symbol: `${name}${idx}`,
				analyst: network(FEATURE_DIM, width, idx + phase),
				candles: candlesOf(idx + phase),
			})),
			manager: network(managerInputDim(width, "mean"), 2, 9 + phase),
			pooling: "mean" as const,
		});
		const base = {
			sectors: [sector("A", 0, WIDTH), sector("B", 3, WIDTH + 2)],
			testFrom: T0 + 60 * 60_000,
			simulator: SIMULATOR,
		};
		const ratios = replaySectors({
			...base,
			allocator: {
				network: network(allocatorInputDim([WIDTH, WIDTH + 2]), 3, 5),
				limits: { maxExposureFraction: 0.5, maxConcentration: 0.3 },
			},
		});
		expect(ratios.feesPaid).toBeGreaterThan(0);
		expect(() => replaySectors(base)).toThrow("need an allocator");
	});
});

describe("attention pooling", () => {
	it("sizes the manager input from the heads and refuses missing weights", () => {
		expect(managerInputDim(WIDTH, "attention", 2)).toBe(15);
		const signal = toAssetSignal([0, 0, 0, 0, 0]);
		expect(() => poolSignals([signal], "attention")).toThrow(/heads/);
		expect(
			poolSignals([signal], "attention", {
				heads: 1,
				weights: new Float32Array(75),
			})
		).toHaveLength(5);
	});
});
