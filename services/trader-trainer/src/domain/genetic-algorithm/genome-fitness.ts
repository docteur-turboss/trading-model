import type { EpisodeScores } from "@trading-model/model-runtime/episode-scores";
import type { FeatureVector } from "@trading-model/model-runtime/feature-vector";
import type {
	Fitness,
	GenomeId,
	PositiveInt,
	Price,
	Ratio,
} from "@trading-model/primitives/primitives";
import type { CrossoverGenome, GAControlGenome } from "./genome-control";
import type { MutationGenome } from "./genome-mutation";
import type { NetworkGenome } from "./genome-network/types";
import { ActivationType } from "./genome-network/types";
import type { RLGenome } from "./genome-rl/types";
import type { DeepReadonly } from "./shared-types";

export interface GenomeFitnessMeta {
	efficiencyScore: Ratio;
	/** Final PnL of each evaluation episode. */
	rawScores: EpisodeScores;
	/** PnL change of every evaluation bar (risk ratios, drawdown). */
	pnlCurve?: EpisodeScores;
	/** Bars per year of the evaluated data: annualises the published ratios. */
	barsPerYear?: number;
	/** Executed trades over the evaluation episodes; 0: the model never trades. */
	trades?: number;
	/** Segment the scores come from; absent: validation, the selection data. */
	evaluatedOn?: "validation" | "test";
	/** Allocator (ADR-0069): the equal-weight sector portfolio as a cumulative price per bar, read instead of the market bars of the test segment. */
	benchmark?: { price: number; timestamp: number }[];
}

export interface Genome {
	id: GenomeId;
	generation: PositiveInt;
	network: NetworkGenome;
	rl: RLGenome;
	mutation: MutationGenome;
	crossover: CrossoverGenome;
	gaControl: GAControlGenome;
}

export type LamarckGenome = Genome & {
	readonly trainedWeights?: Float32Array;
	/** FEATURE_SHARED_TRUNK: output layer of each symbol of the group; `trainedWeights` holds the trunk. */
	readonly heads?: Readonly<Record<string, Float32Array>>;
};

export interface PopMember {
	genome: LamarckGenome;
	fitness: Fitness;
	fitnessMeta: GenomeFitnessMeta;
}

export interface MarketStep {
	/** Close of the bar: what the decision knows, and the wallet's mark. */
	price: Price;
	/**
	 * Where the decision of this bar fills: the open of the next bar (ADR-0066).
	 * Absent on the last bar of a series, which fills at its close.
	 */
	fillPrice?: Price;
	features: FeatureVector;
	timestamp?: number;
	volume?: number;
}

const FlopSoftCapMacs = 5_000_000;
const MemSoftCapBytes = 200_000_000;

const ACT_COST: Record<ActivationType, number> = {
	[ActivationType.Relu]: 1,
	[ActivationType.Sigmoid]: 4,
	[ActivationType.Tanh]: 4,
	[ActivationType.LeakyReLu]: 2,
	[ActivationType.Gelu]: 8,
	[ActivationType.Elu]: 3,
	[ActivationType.Mish]: 8,
	[ActivationType.Linear]: 1,
};

interface ComplexityProfile {
	inferenceFLOPs: number;
	penalty: number;
}

export function estimateComplexity(
	genome: DeepReadonly<LamarckGenome>
): ComplexityProfile {
	const { inputDim, hiddenLayers, outputDim } = genome.network;
	const dims = [
		inputDim,
		...hiddenLayers.map((layer) => layer.neurons),
		outputDim,
	];
	let flops = 0;
	let params = 0;
	for (let i = 1; i < dims.length; i++) {
		const weightCount = dims[i - 1] * dims[i];
		const biasCount = dims[i];
		const act = hiddenLayers[i - 1]?.activation ?? ActivationType.Linear;
		flops += 2 * weightCount + biasCount * (ACT_COST[act] ?? 2);
		params += weightCount + biasCount;
	}
	const effectiveFlops = flops / Math.max(1, genome.rl.horizon.frameSkip);
	const replayBytes = genome.rl.replayBuffer.bufferSize * inputDim * 4 * 2;
	const flopPenalty = Math.min(1, effectiveFlops / FlopSoftCapMacs);
	const memPenalty = Math.min(1, (params * 4 + replayBytes) / MemSoftCapBytes);
	return {
		inferenceFLOPs: flops,
		penalty: 0.6 * flopPenalty + 0.4 * memPenalty,
	};
}

/**
 * Lowers the fitness by a share of its magnitude, so a costlier network ranks
 * lower whatever the sign: scaling a negative fitness by (1 - penalty) would
 * raise it and reward complexity.
 */
export function computeAdjustedFitness(
	baseFitness: number,
	complexity: ComplexityProfile,
	lambdaPenalty = 0.15
): number {
	return (
		baseFitness - Math.abs(baseFitness) * lambdaPenalty * complexity.penalty
	);
}
