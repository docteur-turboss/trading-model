import { describe, expect, it } from "@jest/globals";
import { Price } from "@trading-model/primitives/primitives";
import {
	eventStrength,
	strongestEvents,
} from "../../src/agent/decision-events";
import { FEATURE_DIM } from "../../src/feature-vector-codec";
import type { PolicyGenome } from "../../src/replay";
import {
	allocatorInputDim,
	analystView,
	clipAllocation,
	managerInputDim,
	type PoolingMode,
	poolSignals,
	replaySectors,
	replaySectorsSliced,
	sectorDecision,
	toAssetSignal,
} from "../../src/sector-replay";
import { SLICE_BARS, yielding } from "../../src/sliced";
import { candle, mlp, SIMULATOR, T0, waveCandles } from "./fixtures";

const WIDTH = 5;
const LIMITS = { maxExposureFraction: 0.5, maxConcentration: 0.3 };
const simulator = { ...SIMULATOR, observePosition: false };
const testFrom = T0 + 60 * 60_000;

function network(inputDim: number, outputDim: number, seed: number) {
	const net = mlp(inputDim, outputDim, 3, (idx) => Math.sin(idx * 1.3 + seed));
	const genome = {
		network: net.network,
		rl: { horizon: { frameSkip: 1 } },
	} as PolicyGenome;
	return { genome, weights: net.weights };
}

const asset = (symbol: string, seed: number, width = WIDTH) => ({
	symbol,
	analyst: network(FEATURE_DIM, width, seed),
	candles: waveCandles(300, seed),
});

const run = (pooling: PoolingMode) =>
	replaySectors({
		sectors: [
			{
				// Different class counts: the narrower signals are padded.
				assets: [0, 1, 2].map((idx) => asset(`A${idx}`, idx, WIDTH - idx)),
				manager: network(managerInputDim(WIDTH, pooling), 2, 9),
				pooling,
			},
		],
		testFrom,
		simulator,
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
		// A genome without `output` is a distribution (#4185).
		expect(toAssetSignal([0, 0], 2, { horizon: 4 })).toEqual([0.5, 0.5]);
		expect(() => toAssetSignal([1, 2, 3], 2)).toThrow("2 to 2 classes");
	});

	it("reads the view and confidence of both analyst types from their signal", () => {
		const classes = toAssetSignal([-1, 2, 0], 5);
		expect(analystView(classes)).toEqual({ view: 1, confidence: classes[1] });
		const vector = { output: "vector" as const, horizon: 6 };
		const signal = toAssetSignal([0, 3, 0, 0, 0, 0.2, 0.1], 5, vector);
		expect(analystView(signal, vector)).toEqual({
			view: -0.5,
			confidence: signal[1],
		});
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

	it("cedes after each asset, the prelude and every slice of bars, with the same result", async () => {
		const input = {
			sectors: [
				{
					assets: [0, 1, 2].map((idx) => ({
						...asset(`A${idx}`, idx),
						candles: waveCandles(600, idx),
					})),
					manager: network(managerInputDim(WIDTH, "mean"), 2, 9),
					pooling: "mean" as const,
				},
			],
			testFrom,
			simulator,
		};
		expect(await yielding(replaySectorsSliced(input))).toEqual(
			replaySectors(input)
		);
		// 3 assets + the prelude + 540 test bars in slices of 256.
		expect([...replaySectorsSliced(input)].length).toBe(
			3 + 1 + Math.floor(540 / SLICE_BARS)
		);
	});

	it("computes the ratios on the bar-by-bar PnL changes, costs included", () => {
		const bars = [
			[100, 100],
			[100, 100],
			[100, 110],
			[110, 120],
		].map(([open, close], idx) => candle(idx, open, close));
		// Zero weights: one asset, held at half the equity.
		const idle = (inputDim: number, outputDim: number) => {
			const net = network(inputDim, outputDim, 0);
			return { ...net, weights: net.weights.fill(0) };
		};
		const analyst = idle(FEATURE_DIM, WIDTH);
		const ratios = replaySectors({
			sectors: [
				{
					assets: [{ symbol: "A0", analyst, candles: bars }],
					manager: idle(managerInputDim(WIDTH, "mean"), 2),
					pooling: "mean",
				},
			],
			testFrom: T0 + 60_000,
			simulator: {
				...simulator,
				feeRate: 0.01,
				executionCostRate: 0,
				maxExposureFraction: 1,
			} as typeof simulator,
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
		expect(ratios.maxDrawdown).toBeCloseTo(5 / simulator.initialCash, 6);
	});

	it("refuses a manager that does not fit the pooling mode, or assets sharing no bar", () => {
		const replay = (inputDim: number, from: number) => () =>
			replaySectors({
				sectors: [
					{
						assets: [asset("A0", 0)],
						manager: network(inputDim, 2, 0),
						pooling: "mean",
					},
				],
				testFrom: from,
				simulator,
			});
		expect(replay(15, T0)).toThrow("pooling mode");
		expect(replay(10, T0 + 1e9)).toThrow("fewer than 2 bars");
	});

	it.each([
		[[Number.NaN, 0, 0], {}],
		[[Number.POSITIVE_INFINITY, 0, 0], {}],
		[[0, 0, 0], { maxConcentration: -1 }],
		[[0, 0, 0], { maxExposureFraction: Number.NaN }],
	])("refuses the allocator output %p with limits %p", (out, over) => {
		expect(() => clipAllocation(out, { ...LIMITS, ...over })).toThrow(
			"not finite"
		);
	});

	it.each([[[50, -50, -50, -50]], [[0, 0, 0, 0]], [[-9, -9, -9, 40]]])(
		"clips %p to the concentration and exposure limits",
		(out) => {
			const shares = clipAllocation(out, LIMITS);
			expect(Math.max(...shares)).toBeLessThanOrEqual(0.3 + 1e-12);
			expect(shares.reduce((sum, w) => sum + w, 0)).toBeLessThanOrEqual(
				0.5 + 1e-12
			);
		}
	);

	it("applies the leverage multiplier and appends the hedge share", () => {
		const limits = {
			maxExposureFraction: 0.4,
			maxConcentration: 1,
			maxLeverage: 2,
			maxHedgeFraction: 0.5,
		};
		const [share, hedge] = clipAllocation([50, -50, 50, 0], limits);
		expect(share).toBeCloseTo(0.8, 10);
		expect(hedge).toBeCloseTo(0.25, 10);
	});

	it("cuts a fully invested output at the drawdown limit and to the VaR limit", () => {
		const limits = {
			maxExposureFraction: 1,
			maxConcentration: 1,
			maxDrawdown: 0.05,
			maxVar: 0.01,
		};
		const history = [[-0.04], [0.01]];
		expect(
			clipAllocation([50, -50], limits, { drawdown: 0.06, history })
		).toEqual([0]);
		expect(
			clipAllocation([50, -50], limits, { drawdown: 0, history })[0]
		).toBeCloseTo(0.25, 10);
	});

	it("never breaches the drawdown limit in replay on a series that does without it", () => {
		const falling = waveCandles(300, 0).map((bar, idx) => {
			const price = Price.of(100 * 0.999 ** idx);
			return { ...bar, open: price, high: price, low: price, close: price };
		});
		const limits = { maxExposureFraction: 0.5, maxConcentration: 1 };
		const replayUnder = (maxDrawdown?: number, maxVar?: number) => {
			const applied = { ...limits, maxDrawdown, maxVar };
			// Zero hidden weights and a large first output: always all in the sector.
			const all = network(allocatorInputDim([WIDTH], applied), 2, 5);
			all.weights.fill(0);
			all.weights[all.weights.length - 2] = 50;
			return replaySectors({
				sectors: [
					{
						assets: [{ ...asset("A", 0), candles: falling }],
						manager: network(managerInputDim(WIDTH, "mean"), 2, 9),
						pooling: "mean",
					},
				],
				allocator: { network: all, limits: applied },
				watch: { ...limits, maxDrawdown: 0.05 },
				testFrom,
				simulator: { ...simulator, maxExposureFraction: 1 },
			});
		};
		expect(replayUnder().limitBreaches).toBe(1);
		const limited = replayUnder(0.04);
		expect(limited.limitBreaches).toBe(0);
		expect(limited.maxDrawdown).toBeLessThan(0.05);
		// Losses of 0.1 % a bar: VaR 0.0001 leaves about a tenth of the equity in the sector, not half.
		expect(replayUnder(undefined, 0.0001).maxDrawdown).toBeLessThan(
			replayUnder().maxDrawdown / 3
		);
	});

	it("reports the targets and the peak of every bar, and starts the drawdown from a given peak", () => {
		const limits = { ...LIMITS, maxDrawdown: 0.05 };
		const play = (peak?: number) => {
			const bars: {
				targets: { symbol: string; share: number }[];
				peak: number;
			}[] = [];
			const all = network(allocatorInputDim([WIDTH], limits), 2, 5);
			all.weights.fill(0);
			all.weights[all.weights.length - 2] = 50;
			replaySectors({
				sectors: [
					{
						assets: [asset("A", 0)],
						manager: network(managerInputDim(WIDTH, "mean"), 2, 9),
						pooling: "mean",
					},
				],
				allocator: { network: all, limits },
				testFrom,
				simulator: { ...simulator, maxExposureFraction: 1 },
				peak,
				onBar: (bar) => bars.push({ ...bar, targets: [...bar.targets] }),
			});
			return bars;
		};
		const bars = play();
		expect(bars.length).toBeGreaterThan(2);
		expect(bars[0].targets.map((t) => t.symbol)).toEqual(["A"]);
		expect(bars[0].targets[0].share).toBeGreaterThan(0);
		expect(bars[bars.length - 1].peak).toBeGreaterThanOrEqual(
			simulator.initialCash
		);
		// A peak 20 % above the equity is past `maxDrawdown` from the first bar: all cash.
		expect(play(simulator.initialCash * 1.2)[0].targets[0].share).toBe(0);
	});

	it("replays two sectors under an allocator, and refuses several without one", () => {
		const sector = (name: string, phase: number, width: number) => ({
			assets: [0, 1].map((idx) => asset(`${name}${idx}`, idx + phase, width)),
			manager: network(managerInputDim(width, "mean"), 2, 9 + phase),
			pooling: "mean" as const,
		});
		const base = {
			sectors: [sector("A", 0, WIDTH), sector("B", 3, WIDTH + 2)],
			testFrom,
			simulator,
		};
		const ratios = replaySectors({
			...base,
			allocator: {
				network: network(allocatorInputDim([WIDTH, WIDTH + 2]), 3, 5),
				limits: LIMITS,
			},
		});
		// Pinned before maxDrawdown and maxVar existed: no limit, same replay.
		expect(ratios.feesPaid).toBeCloseTo(1.62499718, 8);
		const off = { ...LIMITS, maxLeverage: 1, maxHedgeFraction: 0 };
		expect(
			replaySectors({
				...base,
				allocator: {
					network: network(allocatorInputDim([WIDTH, WIDTH + 2]), 3, 5),
					limits: off,
				},
			})
		).toEqual(ratios);
		expect(ratios.feesPaid).toBeGreaterThan(0);
		expect(() => replaySectors(base)).toThrow("need an allocator");
	});

	it("keeps only the k strongest events, a tie going to the first symbol", () => {
		const gene = {
			mode: "on_event" as const,
			priceMove: 0.01,
			volumeMultiple: 2,
			minGap: 1,
		};
		expect(eventStrength(0.005, 1, gene)).toBeUndefined();
		expect(eventStrength(0.03, 1, gene)).toBeCloseTo(2);
		const strengths = [0.5, undefined, 2, 2];
		expect([...strongestEvents(strengths, ["a", "b", "c", "d"], 2)]).toEqual([
			2, 3,
		]);
		expect([...strongestEvents(strengths, ["a", "b", "d", "c"], 1)]).toEqual([
			3,
		]);
	});

	it("moves only k assets under an allocator event gene, all of them when k covers the assets", () => {
		const sector = (name: string, phase: number) => ({
			assets: [0, 1].map((idx) => asset(`${name}${idx}`, idx + phase)),
			manager: network(managerInputDim(WIDTH, "mean"), 2, 9 + phase),
			pooling: "mean" as const,
		});
		const withGene = (topK?: number) => {
			const allocator = network(allocatorInputDim([WIDTH, WIDTH]), 3, 5);
			const decision = {
				mode: "on_event" as const,
				priceMove: 1e-9,
				volumeMultiple: 1e-9,
				minGap: 1,
				topK,
			};
			return replaySectors({
				sectors: [sector("A", 0), sector("B", 3)],
				allocator: {
					network: {
						...allocator,
						genome: {
							...allocator.genome,
							rl: { horizon: { frameSkip: 1, decision } },
						},
					},
					limits: LIMITS,
				},
				testFrom,
				simulator,
			});
		};
		const everyAsset = withGene();
		expect(withGene(4)).toEqual(everyAsset);
		expect(withGene(1).feesPaid).toBeLessThan(everyAsset.feesPaid);
	});
});

describe("sector replay history window", () => {
	it("gives the same result with the VaR history bounded, on more than twice VAR_WINDOW bars", () => {
		const limits = {
			maxExposureFraction: 0.5,
			maxConcentration: 1,
			maxVar: 0.0001,
		};
		const all = network(allocatorInputDim([WIDTH], limits), 2, 5);
		all.weights.fill(0);
		all.weights[all.weights.length - 2] = 50;
		const result = replaySectors({
			sectors: [
				{
					assets: [{ ...asset("A", 0), candles: waveCandles(900, 0) }],
					manager: network(managerInputDim(WIDTH, "mean"), 2, 9),
					pooling: "mean",
				},
			],
			allocator: { network: all, limits },
			testFrom,
			simulator: { ...simulator, maxExposureFraction: 1 },
		});
		// Value taken before the history was bounded.
		expect(result.maxDrawdown).toBeCloseTo(0.0072698897099999155, 12);
	});
});
