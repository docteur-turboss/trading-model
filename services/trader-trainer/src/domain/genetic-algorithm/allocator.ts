import {
	eventStrength,
	strongestEvents,
} from "@trading-model/model-runtime/agent/decision-events";
import { FINANCING_RATE_PER_YEAR } from "@trading-model/model-runtime/env/wallet-config";
import { EpisodeScores } from "@trading-model/model-runtime/episode-scores";
import { makePRNG } from "@trading-model/model-runtime/prng";
import { barsPerYear } from "@trading-model/model-runtime/replay-metrics";
import {
	type AllocatorLimits,
	allocate,
	allocatorInputDim,
	allocatorOutputDim,
	poolSignals,
	riskMeter,
	sectorDecision,
	signalWidth,
} from "@trading-model/model-runtime/sector-replay";
import { PositiveInt, Ratio } from "@trading-model/primitives/primitives";
import { DAY_MS } from "@trading-model/primitives/time";
import {
	average,
	evolve,
	network,
	networkConfig,
	type SessionResult,
	type SessionSettings,
	sizedGenome,
} from "./analyst";
import type { WindowSet } from "./generation-types";
import type { GenomeFitnessMeta, LamarckGenome } from "./genome";
import { createDecisionGenome, mutateDecision } from "./genome-rl/decision";
import { SIMULATOR_PARAMS } from "./rl-backend";
import { mutatedChild, sectorBars, weightedReturn } from "./sector-manager";
import type { DeepReadonly } from "./shared-types";

/** Risk limits the trainer's allocator learns under: stop one point below the ADR-0097 test drawdown (the crossing bar overshoots), the daily loss of the risk policy as VaR. */
export const ALLOCATOR_RISK_LIMITS = { maxDrawdown: 0.04, maxVar: 0.01 };

/** Leverage limits (ADR-0076 §8), at or below the `risk-execution` ceilings. */
export const ALLOCATOR_LEVERAGE_LIMITS = {
	maxLeverage: 1.5,
	maxHedgeFraction: 0.25,
};

/** A sector the allocator reads, frozen: its analysts, one window set each, and its manager. */
export interface AllocatorSector {
	windowSets: WindowSet[];
	analysts: readonly DeepReadonly<LamarckGenome>[];
	manager: DeepReadonly<LamarckGenome>;
}

/** Per bar every sector has: the allocator inputs before the limits, each sector's weighted next-bar return. */
interface AllocatorBar {
	timestamp: number;
	view: number[];
	returns: number[];
	weights: number[][];
	assetReturns: number[][];
	/** Per asset, sectors in order: symbol, `barMove` and volume ratio. */
	symbols: string[];
	moves: number[];
	ratios: number[];
}

/** Bars of `segment` shared by every sector, read as `replaySectors` does (pooled mean signal, then exposure, per sector). */
export function allocatorBars(
	sectors: readonly AllocatorSector[],
	segment: "validation" | "test"
): AllocatorBar[] {
	const symbols = sectors.flatMap(({ windowSets }) =>
		windowSets.map((ws) => ws.symbol ?? ws.id)
	);
	const bySector = sectors.map(({ windowSets, analysts, manager }) => {
		const nn = network(manager as LamarckGenome);
		return new Map(
			sectorBars(windowSets, analysts, segment).map((bar) => {
				const { weights, exposure } = sectorDecision(
					bar.inputs.map((input) => nn.forward(input).output)
				);
				const ret = weightedReturn(weights, bar.returns);
				const view = [...poolSignals(bar.signals, "mean"), exposure];
				const row = {
					view,
					ret,
					weights,
					assetReturns: bar.returns,
					moves: bar.moves,
					ratios: bar.ratios,
				};
				return [bar.timestamp, row] as const;
			})
		);
	});
	return [...bySector[0].keys()]
		.filter((ts) => bySector.every((bars) => bars.has(ts)))
		.map((ts) => {
			const rows = bySector.map((bars) => {
				const row = bars.get(ts);
				if (!row) {
					throw new Error(`Allocator: no sector bar at ${ts}`);
				}
				return row;
			});
			return {
				timestamp: ts,
				view: rows.flatMap((row) => row.view),
				returns: rows.map((row) => row.ret),
				weights: rows.map((row) => row.weights),
				assetReturns: rows.map((row) => row.assetReturns),
				symbols,
				moves: rows.flatMap((row) => row.moves),
				ratios: rows.flatMap((row) => row.ratios),
			};
		});
}

/** Most recent bars of the validation segment kept in a trace: bounds the stored size. */
const MAX_TRACE_BARS = 2000;

/** Shares the best allocator held on each bar of the validation segment (sectors in order, then the hedge when leveraged), 4 decimals. */
export interface AllocationTrace {
	segment: "validation";
	/** First and last bar kept, epoch ms. */
	from: number;
	to: number;
	timestamps: number[];
	shares: number[][];
	/** Portfolio value at the end of each kept bar, 1 = start of the segment; absent on traces stored before it existed. */
	equity?: number[];
}

/** Simulated portfolio of a trace: end value (start = 1), summed gains and losses of the bars, worst peak-to-trough fall, shares of the last bar per sector. `undefined` for a trace without `equity`. */
export function portfolioOf(trace: AllocationTrace) {
	const { equity } = trace;
	if (!equity?.length) {
		return;
	}
	let gains = 0;
	let losses = 0;
	let peak = 1;
	let maxDrawdown = 0;
	let previous = 1;
	for (const value of equity) {
		const change = value - previous;
		gains += Math.max(0, change);
		losses += Math.min(0, change);
		peak = Math.max(peak, value);
		maxDrawdown = Math.max(maxDrawdown, (peak - value) / peak);
		previous = value;
	}
	return {
		segment: trace.segment,
		from: trace.from,
		to: trace.to,
		value: previous,
		gains,
		losses,
		maxDrawdown,
		shares: trace.shares[trace.shares.length - 1],
		timestamps: trace.timestamps,
		equity,
	};
}

/** Replays the allocator over `bars`: final equity, limit penalty, equity change of each bar, bars where the shares moved and, with `trace`, the shares held per bar. */
function simulate(
	genome: LamarckGenome,
	bars: readonly AllocatorBar[],
	limits: AllocatorLimits,
	trace = false
) {
	const nn = network(genome);
	const meter = riskMeter(1, limits);
	const history: number[][][] = [];
	const hedged = Boolean(limits.maxHedgeFraction);
	let held = new Array<number>(bars[0].returns.length + Number(hedged)).fill(0);
	const gene = genome.rl.horizon.decision;
	const eventK = gene?.mode === "on_event" ? gene.topK : undefined;
	/** Share of each asset held, flat: an asset that does not decide keeps its share. */
	let kept: number[] = [];
	let equity = 1;
	let previous = bars[0].timestamp;
	const curve: number[] = [];
	const shares: number[][] = [];
	let trades = 0;
	for (const bar of bars) {
		const before = held;
		held = allocate({
			forward: (inputs) => nn.forward(inputs).output,
			view: bar.view,
			limits,
			weights: bar.weights,
			history,
			held,
			drawdown: meter.drawdown,
		});
		trades += Number(held.some((share, idx) => share !== before[idx]));
		if (trace) {
			shares.push(held.map((share) => Math.round(share * 1e4) / 1e4));
		}
		// Borrowed cash and the short pay the financing rate, as in the replay.
		const short = hedged ? held[bar.returns.length] : 0;
		let long = held.reduce((sum, share) => sum + share, 0) - short;
		let gain = 0;
		if (gene && eventK) {
			const deciding = strongestEvents(
				bar.moves.map((move, idx) =>
					eventStrength(move, bar.ratios[idx], gene)
				),
				bar.symbols,
				eventK
			);
			kept = bar.weights
				.flatMap((weights, sector) =>
					weights.map((weight) => weight * held[sector])
				)
				.map((target, idx) => (deciding.has(idx) ? target : (kept[idx] ?? 0)));
			const assetReturns = bar.assetReturns.flat();
			long = kept.reduce((sum, share) => sum + share, 0);
			gain =
				kept.reduce((sum, share, idx) => sum + share * assetReturns[idx], 0) -
				short * assetReturns[0];
		}
		const financing =
			((Math.max(0, long - short - 1) + short) *
				FINANCING_RATE_PER_YEAR *
				(bar.timestamp - previous)) /
			(365 * DAY_MS);
		previous = bar.timestamp;
		const previousEquity = equity;
		equity *=
			1 +
			(gene && eventK
				? gain
				: weightedReturn(
						held,
						hedged ? [...bar.returns, -bar.assetReturns[0][0]] : bar.returns
					)) -
			financing;
		curve.push(equity - previousEquity);
		meter.record(equity);
		history.push(bar.assetReturns);
	}
	return { equity, penalty: meter.penalty, curve, trades, shares };
}

/** One extra replay of `genome` over `bars`, run once on the best allocator of a session. */
function allocationTrace(
	genome: LamarckGenome,
	bars: readonly AllocatorBar[],
	limits: AllocatorLimits
): AllocationTrace {
	const kept = bars.slice(-MAX_TRACE_BARS);
	const { shares, curve } = simulate(genome, bars, limits, true);
	let level = 1;
	const equity = curve.map((change) => {
		level += change;
		return level;
	});
	return {
		segment: "validation",
		from: kept[0].timestamp,
		to: kept[kept.length - 1].timestamp,
		timestamps: kept.map((bar) => bar.timestamp),
		shares: shares.slice(-MAX_TRACE_BARS),
		// Rebased on the bar before the kept window: 1 = start of the kept bars.
		equity: equity
			.slice(-MAX_TRACE_BARS)
			.map((value) => value / (equity[equity.length - kept.length - 1] ?? 1)),
	};
}

/** Compounded portfolio return, the clipped sector shares times each sector's return, minus the limit breaches. */
export function allocatorFitness(
	genome: LamarckGenome,
	bars: readonly AllocatorBar[],
	limits: AllocatorLimits
): number {
	const { equity, penalty } = simulate(genome, bars, limits);
	return equity - 1 - penalty;
}

/**
 * Test-segment meta for the admission verdict (ADR-0069): the allocator's
 * equity change per bar in the simulator's cash units, benchmarked against the
 * equal-weight portfolio of the sectors (cumulative mean sector return).
 */
function allocatorMeta(
	genome: LamarckGenome,
	bars: readonly AllocatorBar[],
	limits: AllocatorLimits
): GenomeFitnessMeta {
	const { curve, trades } = simulate(genome, bars, limits);
	let level = 0;
	const benchmark = bars.map((bar) => {
		level += average(bar.returns);
		return { timestamp: bar.timestamp, price: level };
	});
	return {
		efficiencyScore: Ratio.of(0),
		rawScores: new EpisodeScores([]),
		pnlCurve: new EpisodeScores(
			curve.map((change) => change * SIMULATOR_PARAMS.initialCash)
		),
		barsPerYear: barsPerYear(benchmark),
		trades,
		evaluatedOn: "test",
		benchmark,
	};
}

/** Child allocator: weights perturbed, and with the event genes their mutation. */
function allocatorChild(rng: () => number) {
	const child = mutatedChild("allocator", rng);
	return (parent: LamarckGenome, id: string): LamarckGenome => {
		const next = child(parent, id);
		const { horizon } = next.rl;
		return horizon.decision
			? {
					...next,
					rl: {
						...next.rl,
						horizon: {
							...horizon,
							decision: mutateDecision(horizon.decision, rng),
						},
					},
				}
			: next;
	};
}

/**
 * GA over the allocators (ADR-0076 §5), analysts and managers frozen: one
 * logit per sector plus cash, clipped to `limits` as production does (Q3).
 * Fitness is the portfolio return on the validation bars; no DQN pass.
 */
export async function runAllocatorSession(
	sectors: readonly AllocatorSector[],
	limits: AllocatorLimits,
	settings: SessionSettings,
	signal?: AbortSignal
): Promise<SessionResult<LamarckGenome> & { allocation: AllocationTrace }> {
	const rng = makePRNG(13 + (settings.seedOffset ?? 0));
	const [validation, test] = (["validation", "test"] as const).map((segment) =>
		allocatorBars(sectors, segment)
	);
	if (validation.length < 2) {
		throw new Error(
			`Allocator: fewer than 2 shared validation bars (${validation.length})`
		);
	}
	const widths = sectors.map(({ analysts }) =>
		Math.max(...analysts.map(signalWidth))
	);
	const population = Array.from(
		{ length: settings.populationSize },
		(_, idx): LamarckGenome => {
			const base = sizedGenome(
				`allocator-0-${idx}`,
				allocatorInputDim(widths, limits),
				allocatorOutputDim(sectors.length, limits)
			);
			const genome = {
				...base,
				rl: {
					...base.rl,
					horizon: {
						...base.rl.horizon,
						decision: { ...createDecisionGenome(), topK: PositiveInt.of(2) },
					},
				},
			};
			return {
				...genome,
				trainedWeights: network(
					genome,
					networkConfig(genome, rng)
				).getWeights(),
			};
		}
	);
	const { best, fitness, generation } = await evolve(
		population,
		{
			train: (genome) => genome,
			fitness: (genome) => allocatorFitness(genome, validation, limits),
			child: allocatorChild(rng),
		},
		settings,
		signal
	);
	return {
		bestGenome: best,
		bestFitness:
			test.length > 0 ? allocatorFitness(best, test, limits) : fitness,
		bestFitnessMeta:
			test.length > 0 ? allocatorMeta(best, test, limits) : undefined,
		generation,
		allocation: allocationTrace(best, validation, limits),
	};
}
