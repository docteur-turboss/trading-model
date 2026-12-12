import { ExperienceKind } from "@trading-model/model-runtime/neural-network/type";
import { makePRNG } from "@trading-model/model-runtime/prng";
import { policyNetworkConfig } from "@trading-model/model-runtime/replay";
import { toAssetSignal } from "@trading-model/model-runtime/sector-replay";
import { PositiveInt, Reward } from "@trading-model/primitives/primitives";
import { AgentExperienceHandler } from "../neural-network/agent-experience-handler";
import { NeuralNetwork } from "../neural-network/neural-network";
import { createDefaultGenome } from "./factory";
import type { WindowSet } from "./generation-types";
import type { LamarckGenome, MarketStep } from "./genome";
import { clamp } from "./utils";

/** GA bounds of the analyst genes (ADR-0076 §3, owner decision B.3 on #3171). */
const ANALYST_CLASSES = { min: 3, max: 9 };
const ANALYST_HORIZON = { min: 1, max: 24 };

/** Analyst genes, written in the manifest genome: class `k` holds returns in `[bounds[k-1], bounds[k])`. */
interface AnalystGene {
	classes: number;
	horizon: number;
	bounds: number[];
}

export type AnalystGenome = LamarckGenome & { analyst: AnalystGene };

/** Return of each step `horizon` bars ahead; the last `horizon` steps have none. */
const futureReturns = (steps: MarketStep[], horizon: number): number[] =>
	steps
		.slice(0, -horizon)
		.map((step, idx) => steps[idx + horizon].price / step.price - 1);

/** The `classes - 1` inner quantiles of `returns`: equally filled classes. */
export function classBounds(returns: number[], classes: number): number[] {
	const sorted = [...returns].sort((left, right) => left - right);
	return Array.from(
		{ length: classes - 1 },
		(_, cls) => sorted[Math.floor(((cls + 1) * sorted.length) / classes)]
	);
}

export function classOf(ret: number, bounds: readonly number[]): number {
	const cls = bounds.findIndex((bound) => ret < bound);
	return cls === -1 ? bounds.length : cls;
}

/** Average ranks, ties sharing their mean rank. */
function ranks(values: number[]): number[] {
	const order = values
		.map((_, idx) => idx)
		.sort((left, right) => values[left] - values[right]);
	const out = new Array<number>(values.length);
	for (let first = 0; first < order.length; ) {
		let last = first;
		while (values[order[last + 1]] === values[order[first]]) {
			last++;
		}
		for (let pos = first; pos <= last; pos++) {
			out[order[pos]] = (first + last) / 2;
		}
		first = last + 1;
	}
	return out;
}

/** Spearman correlation of `left` and `right`; 0 when either is constant. */
export function rankCorrelation(left: number[], right: number[]): number {
	const [rl, rr] = [ranks(left), ranks(right)];
	const mid = (rl.length - 1) / 2;
	let [cov, varLeft, varRight] = [0, 0, 0];
	rl.forEach((rank, idx) => {
		cov += (rank - mid) * (rr[idx] - mid);
		varLeft += (rank - mid) ** 2;
		varRight += (rr[idx] - mid) ** 2;
	});
	return varLeft * varRight > 0 ? cov / Math.sqrt(varLeft * varRight) : 0;
}

export const networkConfig = (genome: LamarckGenome, rng: () => number) => ({
	...policyNetworkConfig(genome.network),
	learningRate: genome.rl.learningRate,
	poolMaxSize: genome.rl.replayBuffer.bufferSize,
	rng,
});

export function network(
	genome: LamarckGenome,
	config = networkConfig(genome, Math.random)
): NeuralNetwork {
	const nn = new NeuralNetwork(config);
	if (genome.trainedWeights?.length === nn.parameterCount()) {
		nn.setWeights(new Float32Array(genome.trainedWeights));
	}
	return nn;
}

/**
 * DQN pass over the training steps: the action is the predicted class, the
 * reward 1 when it occurs, every transition terminal. Returns the genome with
 * its trained weights and the class bounds of these steps.
 */
export function trainAnalyst(
	genome: AnalystGenome,
	steps: MarketStep[],
	rng: () => number
): AnalystGenome {
	const { classes, horizon } = genome.analyst;
	const returns = futureReturns(steps, horizon);
	const bounds = classBounds(returns, classes);
	const config = networkConfig(genome, rng);
	const nn = network(genome, config);
	const { rl } = genome;
	const pool = new AgentExperienceHandler(config);
	let epsilon: number = rl.discretePolicy.epsilonStart;
	returns.forEach((ret, idx) => {
		const input = steps[idx].features.toFloat32Array();
		const qValues = nn.forward(input, 0).output;
		const action =
			rng() < epsilon
				? Math.floor(rng() * classes)
				: qValues.indexOf(Math.max(...qValues));
		epsilon = Math.max(
			rl.discretePolicy.epsilonMin,
			epsilon * rl.discretePolicy.epsilonDecay
		);
		pool.remember({
			kind: ExperienceKind.QLearning,
			input,
			output: new Float32Array(0),
			action,
			reward: Reward.of(action === classOf(ret, bounds) ? 1 : 0),
			nextState: input,
			done: true,
		});
		pool.replay(nn, rl.replayBuffer.batchSize, 0);
	});
	return {
		...genome,
		trainedWeights: nn.getWeights(),
		analyst: { ...genome.analyst, bounds },
	};
}

/** GA fitness: rank correlation of the expected class (signal mean) with the realised return. */
export function analystFitness(
	genome: AnalystGenome,
	steps: MarketStep[]
): number {
	const nn = network(genome);
	const returns = futureReturns(steps, genome.analyst.horizon);
	const expected = returns.map((_, idx) =>
		toAssetSignal(
			nn.forward(steps[idx].features.toFloat32Array(), 0).output
		).reduce((sum, share, cls) => sum + share * cls, 0)
	);
	return returns.length > 1 ? rankCorrelation(expected, returns) : 0;
}

const between = (value: number, { min, max }: { min: number; max: number }) =>
	clamp(value, min, max);

function analystGenome(
	id: string,
	inputDim: number,
	gene: Omit<AnalystGene, "bounds">,
	weights?: Float32Array
): AnalystGenome {
	const base = createDefaultGenome(id);
	return {
		...base,
		network: {
			...base.network,
			inputDim: PositiveInt.of(inputDim),
			outputDim: PositiveInt.of(gene.classes),
		},
		analyst: { ...gene, bounds: [] },
		...(weights && { trainedWeights: weights }),
	};
}

export interface SessionSettings {
	generations: number;
	populationSize: number;
	timeBudgetMs: number;
	seedOffset?: number;
}

export interface SessionResult<TGenome> {
	bestGenome: TGenome;
	bestFitness: number;
	generation: number;
}

/**
 * GA + DQN over the analysts of one symbol (ADR-0076 §3): every generation
 * trains each genome on the training steps and scores it on the validation
 * steps; the better half survives, each child moves N or the horizon by one
 * and keeps its parent's weights when its output width is unchanged.
 */
export async function runAnalystSession(
	windowSets: WindowSet[],
	settings: SessionSettings,
	signal?: AbortSignal
): Promise<SessionResult<AnalystGenome>> {
	const rng = makePRNG(7 + (settings.seedOffset ?? 0));
	const pick = ({ min, max }: { min: number; max: number }) =>
		min + Math.floor(rng() * (max - min + 1));
	const last = windowSets[windowSets.length - 1];
	const inputDim = last.train[0].features.toFloat32Array().length;
	// shortcut: newest fold only, not every walk-forward fold; upgrade with the sector manager measure (#3856).
	const { train, validation } = last;
	const population = Array.from({ length: settings.populationSize }, (_, idx) =>
		analystGenome(`analyst-0-${idx}`, inputDim, {
			classes: pick(ANALYST_CLASSES),
			horizon: pick(ANALYST_HORIZON),
		})
	);
	const { best, fitness, generation } = await evolve(
		population,
		{
			train: (genome) => trainAnalyst(genome, train, rng),
			fitness: (genome) => analystFitness(genome, validation),
			child: (parent, id) => {
				const { classes, horizon } = parent.analyst;
				const moved = rng() < 0.5;
				const step = rng() < 0.5 ? -1 : 1;
				const gene = {
					classes: moved ? between(classes + step, ANALYST_CLASSES) : classes,
					horizon: moved ? horizon : between(horizon + step, ANALYST_HORIZON),
				};
				return analystGenome(
					`analyst-${id}`,
					inputDim,
					gene,
					parent.trainedWeights
				);
			},
		},
		settings,
		signal
	);
	return {
		bestGenome: best,
		bestFitness: last.test?.length ? analystFitness(best, last.test) : fitness,
		generation,
	};
}

/**
 * GA loop of the analyst and manager populations (ADR-0076 §4): every
 * generation trains each genome and scores it; the better half survives and
 * the other half are children of the survivors. Throws when no generation ran
 * (an untrained genome is never published).
 */
export async function evolve<TGenome>(
	initial: TGenome[],
	ops: {
		train: (genome: TGenome) => TGenome;
		fitness: (genome: TGenome) => number;
		child: (parent: TGenome, id: string) => TGenome;
	},
	settings: { generations: number; timeBudgetMs: number },
	signal?: AbortSignal
): Promise<{ best: TGenome; fitness: number; generation: number }> {
	let population = initial;
	let scored: { genome: TGenome; fitness: number }[] = [];
	const start = Date.now();
	let generation = 0;
	while (
		generation < settings.generations &&
		Date.now() - start < settings.timeBudgetMs &&
		!signal?.aborted
	) {
		generation++;
		scored = population
			.map(ops.train)
			.map((genome) => ({ genome, fitness: ops.fitness(genome) }))
			.sort((left, right) => right.fitness - left.fitness);
		const parents = scored.slice(0, Math.ceil(scored.length / 2));
		population = population.map((_, idx) => {
			const parent = parents[idx % parents.length].genome;
			return idx < parents.length
				? parent
				: ops.child(parent, `${generation}-${idx}`);
		});
		// The worker reads its stop message between generations (ADR-0044).
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	if (!scored[0]) {
		throw new Error("No generation ran");
	}
	return { best: scored[0].genome, fitness: scored[0].fitness, generation };
}
