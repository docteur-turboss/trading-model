import { makePRNG } from "@trading-model/model-runtime/prng";
import {
	type AllocatorLimits,
	allocatorInputDim,
	clipAllocation,
	poolSignals,
	sectorDecision,
} from "@trading-model/model-runtime/sector-replay";
import { PositiveInt } from "@trading-model/primitives/primitives";
import { evolve, network, networkConfig } from "./analyst";
import { createDefaultGenome } from "./factory";
import type { WindowSet } from "./generation-types";
import type { LamarckGenome } from "./genome";
import { mutatedChild, sectorBars } from "./sector-manager";
import type { DeepReadonly } from "./shared-types";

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
				const ret = weights.reduce(
					(sum, weight, idx) => sum + weight * bar.returns[idx],
					0
				);
				const view = [...poolSignals(bar.signals, "mean"), exposure];
				return [bar.timestamp, { view, ret }] as const;
			})
		);
	});
	return [...bySector[0].keys()]
		.filter((ts) => bySector.every((bars) => bars.has(ts)))
		.map((ts) => {
			const rows = bySector.map(
				(bars) => bars.get(ts) as { view: number[]; ret: number }
			);
			return {
				view: rows.flatMap((row) => row.view),
				returns: rows.map((row) => row.ret),
			};
		});
}

/** Compounded portfolio return: the clipped sector shares times each sector's return, bar after bar. */
function allocatorFitness(
	genome: LamarckGenome,
	bars: readonly AllocatorBar[],
	limits: AllocatorLimits
): number {
	const nn = network(genome);
	return (
		bars.reduce((equity, bar) => {
			const input = [
				...bar.view,
				limits.maxExposureFraction,
				limits.maxConcentration,
			];
			const shares = clipAllocation(
				nn.forward(Float32Array.from(input)).output,
				limits
			);
			const ret = shares.reduce(
				(sum, share, idx) => sum + share * bar.returns[idx],
				0
			);
			return equity * (1 + ret);
		}, 1) - 1
	);
}

/**
 * GA over the allocators (ADR-0076 §5), analysts and managers frozen: one
 * logit per sector plus cash, clipped to `limits` as production does (Q3).
 * Fitness is the portfolio return on the validation bars; no DQN pass.
 */
export async function runAllocatorSession(
	sectors: readonly AllocatorSector[],
	limits: AllocatorLimits,
	settings: {
		generations: number;
		populationSize: number;
		timeBudgetMs: number;
		seedOffset?: number;
	},
	signal?: AbortSignal
): Promise<{
	bestGenome: LamarckGenome;
	bestFitness: number;
	generation: number;
}> {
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
					inputDim: PositiveInt.of(allocatorInputDim(widths)),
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
