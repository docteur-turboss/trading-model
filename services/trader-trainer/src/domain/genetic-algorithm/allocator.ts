import {
	eventStrength,
	strongestEvents,
} from "@trading-model/model-runtime/agent/decision-events";
import { FINANCING_RATE_PER_YEAR } from "@trading-model/model-runtime/env/wallet-config";
import { makePRNG } from "@trading-model/model-runtime/prng";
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
import { PositiveInt } from "@trading-model/primitives/primitives";
import {
	evolve,
	network,
	networkConfig,
	type SessionResult,
	type SessionSettings,
} from "./analyst";
import { createDefaultGenome } from "./factory";
import type { WindowSet } from "./generation-types";
import type { LamarckGenome } from "./genome";
import { createDecisionGenome, mutateDecision } from "./genome-rl/decision";
import { mutatedChild, sectorBars, weightedReturn } from "./sector-manager";
import type { DeepReadonly } from "./shared-types";

/** Risk limits the trainer's allocator learns under: stop one point below the ADR-0097 test drawdown (the crossing bar overshoots), the daily loss of the risk policy as VaR. */
export const ALLOCATOR_RISK_LIMITS = { maxDrawdown: 0.04, maxVar: 0.01 };

/** Added under FEATURE_ALLOCATOR_LEVERAGE (ADR-0076 §8), at or below the `risk-execution` ceilings. */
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
	/** Per asset, sectors in order: symbol, `barMove` and volume ratio (FEATURE_ALLOCATOR_EVENTS). */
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

/** Compounded portfolio return, the clipped sector shares times each sector's return, minus the limit breaches. */
export function allocatorFitness(
	genome: LamarckGenome,
	bars: readonly AllocatorBar[],
	limits: AllocatorLimits
): number {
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
	for (const bar of bars) {
		held = allocate({
			forward: (inputs) => nn.forward(inputs).output,
			view: bar.view,
			limits,
			weights: bar.weights,
			history,
			held,
			drawdown: meter.drawdown,
		});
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
			(365 * 86_400_000);
		previous = bar.timestamp;
		equity *=
			1 +
			(gene && eventK
				? gain
				: weightedReturn(
						held,
						hedged ? [...bar.returns, -bar.assetReturns[0][0]] : bar.returns
					)) -
			financing;
		meter.record(equity);
		history.push(bar.assetReturns);
	}
	return equity - 1 - meter.penalty;
}

/** Child allocator: weights perturbed, and with the event genes their mutation. */
function allocatorChild(rng: () => number, events: boolean) {
	const child = mutatedChild("allocator", rng);
	return (parent: LamarckGenome, id: string): LamarckGenome => {
		const next = child(parent, id);
		const { horizon } = next.rl;
		return events && horizon.decision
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
	signal?: AbortSignal,
	events = false
): Promise<SessionResult<LamarckGenome>> {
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
			const base = createDefaultGenome(`allocator-0-${idx}`);
			const genome = {
				...base,
				...(events && {
					rl: {
						...base.rl,
						horizon: {
							...base.rl.horizon,
							decision: { ...createDecisionGenome(), topK: PositiveInt.of(2) },
						},
					},
				}),
				network: {
					...base.network,
					inputDim: PositiveInt.of(allocatorInputDim(widths, limits)),
					outputDim: PositiveInt.of(allocatorOutputDim(sectors.length, limits)),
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
			child: allocatorChild(rng, events),
		},
		settings,
		signal
	);
	return {
		bestGenome: best,
		bestFitness:
			test.length > 0 ? allocatorFitness(best, test, limits) : fitness,
		generation,
	};
}
