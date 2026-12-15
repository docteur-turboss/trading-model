import { barMove } from "@trading-model/model-runtime/agent/decision-events";
import { ExperienceKind } from "@trading-model/model-runtime/neural-network/type";
import { makePRNG } from "@trading-model/model-runtime/prng";
import {
	managerInputDim,
	poolSignals,
	sectorDecision,
	signalWidth,
	toAssetSignal,
} from "@trading-model/model-runtime/sector-replay";
import {
	type GenomeId,
	PositiveInt,
	Reward,
} from "@trading-model/primitives/primitives";
import { AgentExperienceHandler } from "../neural-network/agent-experience-handler";
import {
	type AnalystGenome,
	evolve,
	network,
	networkConfig,
	type SessionResult,
	type SessionSettings,
} from "./analyst";
import { mutateWeights } from "./evolution-engine";
import { createDefaultGenome } from "./factory";
import type { WindowSet } from "./generation-types";
import type { LamarckGenome, MarketStep } from "./genome";
import type { DeepReadonly } from "./shared-types";

/** One bar every asset of the sector has: each analyst's signal at the widest N, each asset's next-bar return. */
interface SectorBar {
	timestamp: number;
	signals: number[][];
	/** Manager input of each asset: its own signal, then the mean of the sector's. */
	inputs: Float32Array[];
	returns: number[];
	/** Per asset: `barMove` and volume ratio, what the event genes read (FEATURE_ALLOCATOR_EVENTS). */
	moves: number[];
	ratios: number[];
}

/** Weight noise of a child manager. */
const MUTATION_SIGMA = 0.02;

/**
 * Bars of `segment` shared by every window (by timestamp, with a next bar),
 * read through the frozen analysts. Narrower class distributions are padded
 * with zeros to the widest; horizons and bounds are not compared (ADR-0076 §3).
 */
export function sectorBars(
	windowSets: readonly WindowSet[],
	analysts: readonly DeepReadonly<LamarckGenome>[],
	segment: "train" | "validation" | "test"
): SectorBar[] {
	const width = Math.max(...analysts.map(signalWidth));
	const nets = analysts.map((item) => network(item as LamarckGenome));
	const byTime = windowSets.map(
		(ws) =>
			new Map(
				(ws[segment] ?? []).flatMap((step, idx, all) =>
					all[idx + 1] ? [[step.timestamp, [step, all[idx + 1]]] as const] : []
				)
			)
	);
	const common = [...byTime[0].keys()].filter((ts) =>
		byTime.every((steps) => steps.has(ts))
	);
	// Moves over the shared bars only, as `replaySectors` reads them.
	const prices = byTime.map((steps) =>
		common.map((ts) => ({
			price: (steps.get(ts) as readonly [MarketStep, MarketStep])[0].price,
		}))
	);
	return common.map((ts, at) => {
		const rows = byTime.map(
			(steps) => steps.get(ts) as readonly [MarketStep, MarketStep]
		);
		const signals = rows.map(([step], idx) =>
			toAssetSignal(
				nets[idx].forward(step.features.toFloat32Array(), 0).output,
				width,
				(analysts[idx] as Partial<AnalystGenome>).analyst
			)
		);
		const pooled = poolSignals(signals, "mean");
		return {
			timestamp: Number(ts),
			signals,
			inputs: signals.map((signal) =>
				Float32Array.from([...signal, ...pooled])
			),
			returns: rows.map(([step, next]) => next.price / step.price - 1),
			moves: prices.map((series) => barMove(series, at)),
			ratios: rows.map(([step]) => Number(step.features.candle.volumeRatio)),
		};
	});
}

/** Sum of each weight times the return at the same index. */
export const weightedReturn = (
	weights: readonly number[],
	returns: readonly number[]
): number =>
	weights.reduce((sum, weight, idx) => sum + weight * returns[idx], 0);

/** Compounded return of the sector: exposure times the weighted next-bar returns, bar after bar. */
export function managerFitness(
	genome: LamarckGenome,
	bars: readonly SectorBar[]
): number {
	const nn = network(genome);
	return (
		bars.reduce((equity, bar) => {
			const { weights, exposure } = sectorDecision(
				bar.inputs.map((input) => nn.forward(input).output)
			);
			return equity * (1 + exposure * weightedReturn(weights, bar.returns));
		}, 1) - 1
	);
}

/**
 * DQN pass, outputs discretised (ADR-0076 §4): per asset and bar, output 0
 * (weight) is rewarded +1 when the asset beats the sector mean, -1 otherwise;
 * output 1 (exposure) +1 when the sector mean rises, -1 otherwise. Every
 * transition is terminal.
 */
export function trainManager(
	genome: LamarckGenome,
	bars: readonly SectorBar[],
	rng: () => number
): LamarckGenome {
	const config = networkConfig(genome, rng);
	const nn = network(genome, config);
	const pool = new AgentExperienceHandler(config);
	for (const bar of bars) {
		const mean =
			bar.returns.reduce((sum, ret) => sum + ret, 0) / bar.returns.length;
		bar.inputs.forEach((input, idx) => {
			for (const [action, up] of [
				bar.returns[idx] > mean,
				mean > 0,
			].entries()) {
				pool.remember({
					kind: ExperienceKind.QLearning,
					input,
					output: new Float32Array(0),
					action,
					reward: Reward.of(up ? 1 : -1),
					nextState: input,
					done: true,
				});
			}
		});
		pool.replay(nn, genome.rl.replayBuffer.batchSize, 0);
	}
	return { ...genome, trainedWeights: nn.getWeights() };
}

/** Child of `parent`: its weights perturbed, id `<prefix>-<id>`. */
export const mutatedChild =
	(prefix: string, rng: () => number) =>
	(parent: LamarckGenome, id: string): LamarckGenome => ({
		...parent,
		id: `${prefix}-${id}` as GenomeId,
		trainedWeights:
			parent.trainedWeights &&
			mutateWeights({
				weights: parent.trainedWeights,
				rate: 1,
				std: MUTATION_SIGMA,
				rng,
			}),
	});

/**
 * GA + DQN over the managers of one sector (ADR-0076 §4), analysts frozen:
 * one network, shared weights, applied to every asset (inputs: its signal and
 * the mean pool; outputs: weight and exposure). `windowSets` holds the newest
 * fold of each asset, in the order of `analysts`. Fitness is the sector return
 * on the validation bars; children perturb their parent's weights.
 */
export async function runManagerSession(
	windowSets: WindowSet[],
	analysts: readonly DeepReadonly<LamarckGenome>[],
	settings: SessionSettings,
	signal?: AbortSignal
): Promise<SessionResult<LamarckGenome>> {
	const rng = makePRNG(11 + (settings.seedOffset ?? 0));
	const [train, validation, test] = (
		["train", "validation", "test"] as const
	).map((segment) => sectorBars(windowSets, analysts, segment));
	if (train.length < 2 || validation.length < 2) {
		// An untrained manager is never published (as for the analyst).
		throw new Error(
			`Sector manager: fewer than 2 shared bars (train ${train.length}, validation ${validation.length})`
		);
	}
	const width = Math.max(...analysts.map(signalWidth));
	const population = Array.from(
		{ length: settings.populationSize },
		(_, idx): LamarckGenome => {
			const base = createDefaultGenome(`sector-0-${idx}`);
			return {
				...base,
				network: {
					...base.network,
					inputDim: PositiveInt.of(managerInputDim(width, "mean")),
					outputDim: PositiveInt.of(2),
				},
			};
		}
	);
	const { best, fitness, generation } = await evolve(
		population,
		{
			train: (genome) => trainManager(genome, train, rng),
			fitness: (genome) => managerFitness(genome, validation),
			child: mutatedChild("sector", rng),
		},
		settings,
		signal
	);
	return {
		bestGenome: best,
		bestFitness: test.length > 0 ? managerFitness(best, test) : fitness,
		generation,
	};
}
