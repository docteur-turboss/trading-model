import { describe, expect, it, jest } from "@jest/globals";
import type { CandleData } from "@trading-model/contracts/market-data.types";
import { Price } from "@trading-model/primitives/primitives";
import { AGENT_STATE_DIM } from "../../src/agent/agent-state";
import { decisionBars, playEpisode } from "../../src/agent/decision-events";
import { TradingAgent } from "../../src/agent/trading-agent";
import { FEATURE_DIM } from "../../src/feature-vector-codec";
import { candleSteps } from "../../src/features/feature-builder";
import * as networkSerialization from "../../src/neural-network/network-serialization";
import {
	decideOnLastBar,
	MIN_DECISION_BARS,
	type PolicyGenome,
	policyAgentConfig,
	replayModel,
	replayModelSliced,
} from "../../src/replay";
import { SLICE_BARS, yielding } from "../../src/sliced";
import { mlp, SIMULATOR, T0, waveCandles } from "./fixtures";

const candles = waveCandles(560);

function genome(variant: "every-bar" | "on-event"): {
	genome: PolicyGenome;
	weights: Float32Array;
} {
	const event = variant === "on-event";
	// Weights the greedy policy trades with on these candles.
	const { network, weights } = mlp(
		FEATURE_DIM + AGENT_STATE_DIM + (event ? 1 : 0),
		event ? 5 : 3,
		4,
		(idx) => (event ? Math.cos(idx * 0.9) * 2 : Math.sin(idx * 1.7))
	);
	const decision = {
		mode: "on_event" as const,
		priceMove: 0.01,
		volumeMultiple: 1,
		minGap: 2,
	};
	return {
		genome: {
			network: {
				...network,
				...(event && {
					actionSet: "sized_50_100" as const,
					inputMask: [true, false],
				}),
			},
			rl: {
				horizon: event ? { frameSkip: 1, decision } : { frameSkip: 3 },
			},
		},
		weights,
	};
}

const replayInput = (variant: "every-bar" | "on-event" = "every-bar") => ({
	...genome(variant),
	simulator: SIMULATOR,
	candles,
});

describe("replayModel (ADR-0079 §3)", () => {
	const testFrom = candles[80].timestamp;

	it.each(["every-bar", "on-event"] as const)(
		"plays the test steps greedily and gives the admission ratios (%s)",
		(variant) => {
			const replay = () => replayModel({ ...replayInput(variant), testFrom });
			const ratios = replay();
			expect(ratios.sharpe).not.toBe(0);
			expect(Number.isFinite(ratios.calmar)).toBe(true);
			expect(replay()).toEqual(ratios);
		}
	);

	it("cedes the event loop every slice of bars and gives the same ratios as the synchronous replay", async () => {
		const input = { ...replayInput(), testFrom };
		let turns = 0;
		let running = true;
		const probe = () => {
			turns++;
			if (running) {
				setImmediate(probe);
			}
		};
		probe();
		const ratios = await yielding(replayModelSliced(input));
		running = false;
		expect(ratios).toEqual(replayModel(input));
		expect(turns).toBeGreaterThanOrEqual(1);
		const pauses = [...replayModelSliced(input)].length;
		expect(pauses).toBe(Math.floor((candles.length - 80) / SLICE_BARS));
	});

	it("stops at the next pause when the signal aborts", async () => {
		const abort = new AbortController();
		abort.abort();
		await expect(
			yielding(replayModelSliced({ ...replayInput(), testFrom }), abort.signal)
		).rejects.toThrow();
	});

	it("replays at the manifest exposure cap, default 0.1 when absent", () => {
		const { network } = genome("every-bar").genome;
		const cap = (maxExposureFraction?: number) =>
			policyAgentConfig(network, { ...SIMULATOR, maxExposureFraction }).wallet
				.maxExposureFraction;
		expect(cap(1)).toBe(1);
		expect(cap()).toBe(0.1);
	});

	it("drops inconsistent candles and those before the last gap, as the trainer does", () => {
		const replay = (bars: CandleData[]) =>
			replayModel({ ...replayInput(), testFrom, candles: bars });
		const outlier = { close: 1, volume: 1e6 };
		const early = { ...candles[0], ...outlier, timestamp: T0 - 600_000 };
		const broken = {
			...candles[50],
			...outlier,
			timestamp: candles[50].timestamp + 1,
		};
		expect(
			replay([
				early,
				...candles.slice(0, 51),
				broken,
				...candles.slice(51),
			] as CandleData[])
		).toEqual(replay(candles));
	});
});

describe("decideOnLastBar (ADR-0087)", () => {
	it.each(["every-bar", "on-event"] as const)(
		"decides on the replay's bars with its barsSince as the window slides (%s)",
		(variant) => {
			const input = replayInput(variant);
			const { horizon } = input.genome.rl;
			if (horizon.decision) {
				horizon.decision = {
					...horizon.decision,
					minGap: 30,
					anchorBars: 40,
				};
			}
			const step = jest.spyOn(TradingAgent.prototype, "step");
			const lastBarsSince = () =>
				step.mock.calls[step.mock.calls.length - 1][3];
			const testFrom = candles[80].timestamp;
			const steps = candleSteps(candles.slice(0, 300), testFrom);
			replayModel({ ...input, testFrom, candles: candles.slice(0, 300) });
			const played = step.mock.calls.map((call) => call[3]);
			// From bar 200, both series have the history the anchored chain needs.
			const from = candles[200].timestamp;
			const replayed = decisionBars(steps, horizon).flatMap((index, rank) =>
				steps[index].timestamp >= from
					? [[steps[index].timestamp, played[rank]]]
					: []
			);
			// Each call is stateless, as after a restart.
			const live = candles.slice(200, 300).flatMap((bar, idx) => {
				const window = candles.slice(81 + idx, 201 + idx);
				return decideOnLastBar({ ...input, candles: window })?.decisionBar
					? [[bar.timestamp, lastBarsSince()]]
					: [];
			});
			step.mockRestore();
			expect(live).toEqual(replayed);
			expect(live.length).toBeGreaterThan(1);
		}
	);

	it.each(["every-bar", "on-event"] as const)(
		"decides on the last bar of the window, the same way twice (%s)",
		(variant) => {
			const input = replayInput(variant);
			const decideAll = () =>
				Array.from({ length: 60 }, (_, idx) =>
					decideOnLastBar({ ...input, candles: candles.slice(0, 61 + idx) })
				);
			const answers = decideAll();
			for (const [idx, answer] of answers.entries()) {
				expect(answer?.barTimestamp).toBe(candles[60 + idx].timestamp);
			}
			expect(answers.map((answer) => answer?.position)).toEqual(
				decideAll().map((answer) => answer?.position)
			);
			// The window starts at the same bar: a position change is an order on the last bar.
			const moves = answers.filter(
				(answer, idx) =>
					idx > 0 && answer?.position !== answers[idx - 1]?.position
			);
			// The every-bar weights only hold on these last bars.
			expect(moves.length > 0).toBe(variant === "on-event");
			// A model already long holds its target on a bar where it does not trade.
			expect(
				answers.some(
					(answer, idx) =>
						idx > 0 &&
						answer?.position !== 0 &&
						answer?.position === answers[idx - 1]?.position
				)
			).toBe(true);
		}
	);

	it.each([3, 4])(
		"changes position only on a frameSkip %i decision bar or the next one, in absolute time",
		(frameSkip) => {
			const base = replayInput();
			const input = {
				...base,
				genome: { ...base.genome, rl: { horizon: { frameSkip } } },
				weights: base.weights.map((_, idx) => Math.sin(idx * 1.1) * 5),
			};
			let moves = 0;
			// Window starts of every parity, growing one bar at a time from the same start.
			for (let start = 0; start < frameSkip; start++) {
				let previous: number | undefined;
				for (let end = start + 100; end < start + 200; end++) {
					const answer = decideOnLastBar({
						...input,
						candles: candles.slice(start, end),
					});
					if (previous !== undefined && answer?.position !== previous) {
						moves++;
						// An order fills on the bar after the decision.
						expect([0, 1]).toContain(
							Math.round(candles[end - 1].timestamp / 60_000) % frameSkip
						);
					}
					previous = answer?.position;
				}
			}
			expect(moves).toBeGreaterThan(0);
		}
	);

	it("feeds the network the signal inputs of the replay on the same window (ADR-0081 §5)", () => {
		const { network, weights } = mlp(
			FEATURE_DIM + AGENT_STATE_DIM + 3,
			3,
			4,
			(idx) => Math.sin(idx * 1.7)
		);
		const window = candles.slice(0, 100);
		const key = "BTC:social:pageviews";
		const signals = {
			keys: [key],
			norms: { [key]: { mean: 1, std: 2 } },
			signals: [10, 40, 70].map((at, idx) => ({
				assetId: "BTC",
				sector: null,
				area: null,
				dimension: "social",
				id: `s${idx}`,
				observedAt: new Date(window[at].closeTimestamp).toISOString(),
				confidenceScore: 0.8,
				payload: { metric: "pageviews", value: idx + 5 },
			})) as never,
		};
		const input = {
			genome: { network, rl: { horizon: { frameSkip: 1 } } } as PolicyGenome,
			weights,
			simulator: SIMULATOR,
			candles: window,
		};
		const step = jest.spyOn(TradingAgent.prototype, "step");
		const inputsOf = (run: () => unknown) => {
			step.mockClear();
			run();
			return step.mock.calls.map((call) => Array.from(call[0]));
		};
		const live = inputsOf(() => decideOnLastBar({ ...input, signals }));
		const replayed = inputsOf(() =>
			replayModel({ ...input, testFrom: window[0].timestamp, signals })
		);
		const without = inputsOf(() =>
			decideOnLastBar({ ...input, signals: { ...signals, signals: [] } })
		);
		step.mockRestore();
		expect(live.length).toBeGreaterThan(50);
		expect(live).toEqual(replayed);
		expect(live).not.toEqual(without);
	});

	it("has no decision when a gap leaves fewer than the minimum bars", () => {
		const decideAfterGap = (kept: number) =>
			decideOnLastBar({
				...replayInput(),
				// Two bars missing: wider than the one tolerated.
				candles: [...candles.slice(0, 100), ...candles.slice(102, 102 + kept)],
			});
		expect(decideAfterGap(MIN_DECISION_BARS - 1)).toBeUndefined();
		expect(decideAfterGap(MIN_DECISION_BARS)).toBeDefined();
	});

	it("keeps the window across one missing or inconsistent bar, with nothing invented (#4509)", () => {
		// Ten bars after the hole: too few if the window restarted there.
		const window = candles.slice(0, 111);
		const decide = (bars: CandleData[]) =>
			decideOnLastBar({ ...replayInput(), candles: bars });
		const missing = [...window.slice(0, 100), ...window.slice(101)];
		// low above open: dropped, which leaves the same one-bar hole.
		const broken = window.map((candle, idx) =>
			idx === 100 ? { ...candle, low: Price.of(candle.high + 1) } : candle
		);
		expect(decide(missing)?.barTimestamp).toBe(window[110].timestamp);
		// The bad bar is dropped, not replaced: same answer as without it.
		expect(decide(broken)).toEqual(decide(missing));
	});

	it("decides the same with the network built once per weights as with a fresh one, across holes", () => {
		const base = replayInput("on-event");
		// A hole at bar 130: some windows restart after it.
		const bars = [...candles.slice(0, 130), ...candles.slice(132, 260)];
		const series = Array.from({ length: 120 }, (_, idx) =>
			bars.slice(idx, idx + 130)
		);
		const decide = (weights: () => Float32Array) =>
			series.map((window) =>
				decideOnLastBar({ ...base, weights: weights(), candles: window })
			);
		const shared = base.weights;
		expect(decide(() => shared)).toEqual(decide(() => shared.slice()));
	});

	it("builds the network once per weights array and genome", () => {
		const base = replayInput("on-event");
		const window = candles.slice(0, 130);
		const built = jest.spyOn(networkSerialization, "setWeights");
		const decide = (input: Partial<typeof base> = {}) =>
			decideOnLastBar({ ...base, candles: window, ...input });
		try {
			decide();
			decide();
			expect(built).toHaveBeenCalledTimes(1);
			// A new version (or reloaded weights) is a new array.
			decide({ weights: base.weights.slice() });
			expect(built).toHaveBeenCalledTimes(2);
			// Same weights, other genome: the old network is not served.
			decide({ genome: structuredClone(base.genome) });
			expect(built).toHaveBeenCalledTimes(3);
		} finally {
			built.mockRestore();
		}
	});

	it("decides on a daily series with weekends and holidays", () => {
		const DAY = 86_400_000;
		// 500 calendar days of a stock: no weekend bar, one Monday off in ten.
		const daily = Array.from({ length: 500 }, (_, day) => day)
			.filter((day) => day % 7 < 5 && day % 70 !== 0)
			.map((day, idx) => ({
				...candles[idx % candles.length],
				timestamp: day * DAY,
				closeTimestamp: (day + 1) * DAY - 1,
			})) as unknown as CandleData[];
		expect(
			decideOnLastBar({ ...replayInput(), candles: daily })?.barTimestamp
		).toBe(daily[daily.length - 1].timestamp);
	});
});

describe("playEpisode last bar", () => {
	it("marks a buy to the final close when the last bar is no decision", () => {
		const steps = [100, 100, 90].map((price) => ({ price }) as never);
		const curve: number[] = [];
		let mark = 100;
		const { pnl } = playEpisode(
			steps,
			{ frameSkip: 3 },
			{
				step: () => undefined,
				pnl: (last?: { price: number }) => {
					mark = last?.price ?? mark;
					return mark - 100;
				},
			},
			curve
		);
		expect(pnl).toBe(-10);
		expect(curve[2]).toBe(-10);
	});

	it("plays the bars it is given instead of computing them", () => {
		const steps = [100, 100, 90].map((price) => ({ price }) as never);
		const seen: unknown[] = [];
		playEpisode(
			steps,
			{ frameSkip: 3 },
			{ step: (step) => seen.push(step), pnl: () => 0 },
			[],
			undefined,
			[1]
		);
		expect(seen).toEqual([steps[1]]);
	});
});
