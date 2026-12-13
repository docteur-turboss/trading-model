import { ExperienceKind } from "@trading-model/model-runtime/neural-network/type";
import { makePRNG } from "@trading-model/model-runtime/prng";
import { policyNetworkConfig } from "@trading-model/model-runtime/replay";
import {
	SCORE_LEVELS,
	toAssetSignal,
} from "@trading-model/model-runtime/sector-replay";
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
	/** `vector` (#4185): the outputs are score levels, volatility, liquidity; `bounds` their two units. */
	output?: "vector";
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

/** Spearman correlation of `left` and `right`, each pair weighted; 0 when either is constant. */
export function rankCorrelation(
	left: number[],
	right: number[],
	weights: number[] = left.map(() => 1)
): number {
	const [rl, rr] = [ranks(left), ranks(right)];
	const total = weights.reduce((sum, weight) => sum + weight, 0);
	const mean = (values: number[]) =>
		values.reduce((sum, value, idx) => sum + value * weights[idx], 0) / total;
	const [midLeft, midRight] = [mean(rl), mean(rr)];
	let [cov, varLeft, varRight] = [0, 0, 0];
	rl.forEach((rank, idx) => {
		cov += weights[idx] * (rank - midLeft) * (rr[idx] - midRight);
		varLeft += weights[idx] * (rank - midLeft) ** 2;
		varRight += weights[idx] * (rr[idx] - midRight) ** 2;
	});
	return varLeft * varRight > 0 ? cov / Math.sqrt(varLeft * varRight) : 0;
}

const average = (values: number[]) =>
	values.reduce((sum, value) => sum + value, 0) / values.length;

/** Realised over the `horizon` bars after each step: volatility (RMS of 1-bar returns) and mean volume ratio. */
function realised(steps: MarketStep[], horizon: number) {
	const squares = futureReturns(steps, 1).map((ret) => ret ** 2);
	return futureReturns(steps, horizon).map((_, idx) => ({
		volatility: Math.sqrt(average(squares.slice(idx, idx + horizon))),
		volume: average(
			steps
				.slice(idx + 1, idx + horizon + 1)
				.map((step) => step.features.candle.volumeRatio)
		),
	}));
}

/** Units of a vector analyst: mean realised volatility and median volume of these steps (1 when zero). */
function vectorUnits(steps: MarketStep[], horizon: number): number[] {
	const volumes = steps.map((step) => step.features.candle.volumeRatio);
	return [
		average(realised(steps, horizon).map((bar) => bar.volatility)) || 1,
		volumes.sort((left, right) => left - right)[volumes.length >> 1] || 1,
	];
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
 * reward 1 when it occurs, every transition terminal. A vector analyst plays a
 * score level, earns level × sign of the return at the horizon, and regresses
 * volatility and liquidity (#4185). Returns the genome with its trained weights
 * and the class bounds (vector: the units) of these steps.
 */
export function trainAnalyst(
	genome: AnalystGenome,
	steps: MarketStep[],
	rng: () => number
): AnalystGenome {
	const { classes, horizon, output } = genome.analyst;
	const vector = output === "vector";
	const returns = futureReturns(steps, horizon);
	const bounds = vector
		? vectorUnits(steps, horizon)
		: classBounds(returns, classes);
	const targets = vector ? realised(steps, horizon) : [];
	const config = networkConfig(genome, rng);
	const nn = network(genome, config);
	const { rl } = genome;
	const pool = new AgentExperienceHandler(config);
	let epsilon: number = rl.discretePolicy.epsilonStart;
	returns.forEach((ret, idx) => {
		const input = steps[idx].features.toFloat32Array();
		const qValues = nn.forward(input, 0).output.slice(0, classes);
		const action =
			rng() < epsilon
				? Math.floor(rng() * classes)
				: qValues.indexOf(Math.max(...qValues));
		epsilon = Math.max(
			rl.discretePolicy.epsilonMin,
			epsilon * rl.discretePolicy.epsilonDecay
		);
		const remember = (head: number, reward: number) =>
			pool.remember({
				kind: ExperienceKind.QLearning,
				input,
				output: new Float32Array(0),
				action: head,
				reward: Reward.of(reward),
				nextState: input,
				done: true,
			});
		if (vector) {
			remember(action, SCORE_LEVELS[action] * Math.sign(ret));
			remember(classes, targets[idx].volatility / bounds[0]);
			remember(classes + 1, targets[idx].volume / bounds[1]);
		} else {
			remember(action, action === classOf(ret, bounds) ? 1 : 0);
		}
		pool.replay(nn, rl.replayBuffer.batchSize, 0);
	});
	return {
		...genome,
		trainedWeights: nn.getWeights(),
		analyst: { ...genome.analyst, bounds },
	};
}

/**
 * Rank correlation with the realised return of the expected class, or of a
 * vector analyst's score weighted by its confidence.
 */
function analystCorrelation(
	genome: AnalystGenome,
	steps: MarketStep[]
): number {
	const nn = network(genome);
	const returns = futureReturns(steps, genome.analyst.horizon);
	const signals = returns.map((_, idx) =>
		toAssetSignal(
			nn.forward(steps[idx].features.toFloat32Array(), 0).output,
			undefined,
			genome.analyst
		)
	);
	if (returns.length < 2) {
		return 0;
	}
	return genome.analyst.output === "vector"
		? rankCorrelation(
				signals.map(([score]) => score),
				returns,
				signals.map(([, confidence]) => confidence)
			)
		: rankCorrelation(
				signals.map((shares) =>
					shares.reduce((sum, share, cls) => sum + share * cls, 0)
				),
				returns
			);
}

/**
 * GA fitness: the correlation, minus, for a vector analyst, its volatility error
 * relative to the mean realised one (`penalised: false`: the correlation alone).
 */
export function analystFitness(
	genome: AnalystGenome,
	steps: MarketStep[],
	penalised = true
): number {
	const correlation = analystCorrelation(genome, steps);
	const { output, horizon, bounds } = genome.analyst;
	if (!penalised || output !== "vector" || steps.length <= horizon) {
		return correlation;
	}
	const nn = network(genome);
	const actual = realised(steps, horizon).map((bar) => bar.volatility);
	const error = average(
		actual.map((volatility, idx) => {
			const raw = nn.forward(steps[idx].features.toFloat32Array(), 0).output;
			return Math.abs(
				Math.max(0, raw[SCORE_LEVELS.length]) * bounds[0] - volatility
			);
		})
	);
	return correlation - error / (average(actual) || 1);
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
			outputDim: PositiveInt.of(
				gene.output === "vector" ? gene.classes + 2 : gene.classes
			),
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
	/** FEATURE_ANALYST_SIGNAL_VECTOR: the analysts emit a signal vector. */
	signalVector?: boolean;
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
	const vector = settings.signalVector === true;
	const population = Array.from({ length: settings.populationSize }, (_, idx) =>
		analystGenome(
			`analyst-0-${idx}`,
			inputDim,
			vector
				? {
						output: "vector",
						classes: SCORE_LEVELS.length,
						horizon: pick(ANALYST_HORIZON),
					}
				: {
						classes: pick(ANALYST_CLASSES),
						horizon: pick(ANALYST_HORIZON),
					}
		)
	);
	const { best, fitness, generation } = await evolve(
		population,
		{
			train: (genome) => trainAnalyst(genome, train, rng),
			fitness: (genome) => analystFitness(genome, validation),
			child: (parent, id) => {
				const { classes, horizon } = parent.analyst;
				// The levels of a vector analyst are fixed: only its horizon moves.
				const moved = !vector && rng() < 0.5;
				const step = rng() < 0.5 ? -1 : 1;
				const gene = {
					...parent.analyst,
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
