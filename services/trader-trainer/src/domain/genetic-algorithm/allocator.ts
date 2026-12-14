import { makePRNG } from "@trading-model/model-runtime/prng";
import {
	type AllocatorLimits,
	allocate,
	allocatorInputDim,
	poolSignals,
	riskMeter,
	sectorDecision,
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
import { mutatedChild, sectorBars, weightedReturn } from "./sector-manager";
import type { DeepReadonly } from "./shared-types";

/** Risk limits the trainer's allocator learns under: stop one point below the ADR-0097 test drawdown (the crossing bar overshoots), the daily loss of the risk policy as VaR. */
export const ALLOCATOR_RISK_LIMITS = { maxDrawdown: 0.04, maxVar: 0.01 };

/** A sector the allocator reads, frozen: its analysts, one window set each, and its manager. */
export interface AllocatorSector {
	windowSets: WindowSet[];
	analysts: readonly DeepReadonly<LamarckGenome>[];
	manager: DeepReadonly<LamarckGenome>;
}

/** Per bar every sector has: the allocator inputs before the limits, each sector's weighted next-bar return. */
interface AllocatorBar {
	view: number[];
	returns: number[];
	weights: number[][];
	assetReturns: number[][];
}

/** Bars of `segment` shared by every sector, read as `replaySectors` does (pooled mean signal, then exposure, per sector). */
function allocatorBars(
	sectors: readonly AllocatorSector[],
	segment: "validation" | "test"
): AllocatorBar[] {
	const bySector = sectors.map(({ windowSets, analysts, manager }) => {
		const nn = network(manager as LamarckGenome);
		return new Map(
			sectorBars(windowSets, analysts, segment).map((bar) => {
				const { weights, exposure } = sectorDecision(
					bar.inputs.map((input) => nn.forward(input).output)
				);
				const ret = weightedReturn(weights, bar.returns);
				const view = [...poolSignals(bar.signals, "mean"), exposure];
				const row = { view, ret, weights, assetReturns: bar.returns };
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
				view: rows.flatMap((row) => row.view),
				returns: rows.map((row) => row.ret),
				weights: rows.map((row) => row.weights),
				assetReturns: rows.map((row) => row.assetReturns),
			};
		});
}

/** Compounded portfolio return, the clipped sector shares times each sector's return, minus the limit breaches. */
function allocatorFitness(
	genome: LamarckGenome,
	bars: readonly AllocatorBar[],
	limits: AllocatorLimits
): number {
	const nn = network(genome);
	const meter = riskMeter(1, limits);
	const history: number[][][] = [];
	let held = bars[0].returns.map(() => 0);
	let equity = 1;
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
		equity *= 1 + weightedReturn(held, bar.returns);
		meter.record(equity);
		history.push(bar.assetReturns);
	}
	return equity - 1 - meter.penalty;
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
		Math.max(...analysts.map((item) => item.network.outputDim))
	);
	const population = Array.from(
		{ length: settings.populationSize },
		(_, idx): LamarckGenome => {
			const base = createDefaultGenome(`allocator-0-${idx}`);
			const genome = {
				...base,
				network: {
					...base.network,
					inputDim: PositiveInt.of(allocatorInputDim(widths, limits)),
					outputDim: PositiveInt.of(sectors.length + 1),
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
			child: mutatedChild("allocator", rng),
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
