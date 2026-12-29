import { setImmediate } from "node:timers/promises";
import { getLogger } from "@trading-model/contracts/logger-registry";
import { barsPerYear } from "@trading-model/model-runtime/replay-metrics";
import type { EvaluationPnl } from "./evaluation-phase";
import { evalPhase } from "./evaluation-phase";
import { computeAllResults, lamarckianUpdate } from "./evaluation-utils";
import {
	validateEvalResult,
	validateGenomeInputs,
} from "./evaluation-validation";
import type { GaTelemetry } from "./ga-telemetry";
import type { WindowSet } from "./generation-types";
import type { GenomeFitnessMeta, LamarckGenome } from "./genome";
import type { BackendFactory } from "./rl-backend";
import {
	keepHead,
	type PooledReplay,
	switchHead,
	withHeadOf,
} from "./shared-trunk";
import type { DeepReadonly } from "./shared-types";
import { deepFreeze } from "./shared-types";
import { trainSteps } from "./training-phase";

type WindowResult = EvaluationPnl & { failed: boolean };

/**
 * Trains the windows of one round, one decision each in turn, then scores each.
 * A round holds several windows (distinct symbols) only with `pooled`: the
 * network weights then travel from one backend to the next, with a head switch.
 */
function evaluateGenomeOnRound(
	genome: DeepReadonly<LamarckGenome>,
	round: WindowSet[],
	backendFactory: BackendFactory,
	telemetry?: GaTelemetry,
	rng?: () => number,
	pooled?: PooledReplay
): { updatedGenome: DeepReadonly<LamarckGenome>; results: WindowResult[] } {
	for (const windowSet of round) {
		validateGenomeInputs(genome, windowSet);
	}

	try {
		if (pooled) {
			Object.assign(pooled, { symbol: round[0].symbol, genome });
		}
		const lanes = round.map((windowSet) => {
			const { symbol = "" } = windowSet;
			const start = symbol ? withHeadOf(genome, symbol) : genome;
			const backend = backendFactory(start, pooled);
			const steps = trainSteps({
				backend,
				trainData: windowSet.train,
				genome: start,
				rng,
			});
			return { windowSet, symbol, start, backend, steps };
		});

		let holder = lanes[0];
		let running = lanes;
		while (running.length > 0) {
			running = running.filter((lane) => {
				if (pooled && lane !== holder) {
					pooled.genome = switchHead(
						pooled.genome,
						holder.symbol,
						lane.symbol,
						{
							getWeights: () => holder.backend.getWeights(),
							setWeights: (weights) => lane.backend.setWeights(weights),
						}
					);
					pooled.symbol = lane.symbol;
					holder = lane;
				}
				return !lane.steps.next().done;
			});
		}

		// The replay may have trained the heads of other symbols.
		const last = lamarckianUpdate(
			pooled ? { ...holder.start, heads: pooled.genome.heads } : holder.start,
			holder.backend
		);
		const trained = holder.symbol ? keepHead(last, holder.symbol) : last;

		let updatedGenome = genome;
		const results = round.map((windowSet) => {
			const { symbol } = windowSet;
			updatedGenome = deepFreeze(
				symbol ? withHeadOf(trained, symbol) : trained
			);
			const evalResult = evalPhase({
				genome: updatedGenome,
				validationData: windowSet.validation,
				backendFactory,
			});
			validateEvalResult(evalResult);
			return { ...evalResult, failed: false };
		});

		return { updatedGenome, results };
	} catch (err) {
		const reason = err instanceof Error ? err.message : "unknown";
		telemetry?.evaluationFailed(reason);
		getLogger().error("Genome evaluation failed", {
			context: { reason },
		});
		return {
			updatedGenome: genome,
			results: [{ episodePnl: [], pnlCurve: [], failed: true }],
		};
	}
}

/** The first window of every symbol, then the second of every symbol, and so on. */
function symbolRounds(windowSets: WindowSet[]): WindowSet[][] {
	const seen = new Map<string | undefined, number>();
	const rounds: WindowSet[][] = [];
	for (const windowSet of windowSets) {
		const rank = seen.get(windowSet.symbol) ?? 0;
		seen.set(windowSet.symbol, rank + 1);
		rounds[rank] ??= [];
		rounds[rank].push(windowSet);
	}
	return rounds;
}

/**
 * Trains then scores one genome on each window in turn (validation wallet PnL,
 * not the shaped reward); trained weights carry over (Lamarckian).
 */
export function evaluateGenomeAllWindows(
	genome: DeepReadonly<LamarckGenome>,
	windowSets: WindowSet[],
	backendFactory: BackendFactory,
	telemetry?: GaTelemetry,
	rng?: () => number
): Promise<{
	updatedGenome: DeepReadonly<LamarckGenome>;
	meta: GenomeFitnessMeta;
	objectives: { avgPnl: number; sharpe: number; negFlops: number };
}> {
	const episodePnl: number[] = [];
	const pnlCurve: number[] = [];
	let failed = false;

	let currentGenome = genome;

	// Set on every genome of a FEATURE_SHARED_ENCODERS run; `encoders` is not.
	const pooled: PooledReplay | undefined =
		genome.gaControl.encoderGene && windowSets.every((ws) => ws.symbol)
			? { symbol: "", genome }
			: undefined;

	for (const round of pooled
		? symbolRounds(windowSets)
		: windowSets.map((ws) => [ws])) {
		const { updatedGenome, results } = evaluateGenomeOnRound(
			currentGenome,
			round,
			backendFactory,
			telemetry,
			rng,
			pooled
		);
		currentGenome = updatedGenome;
		// push per value, not push(...): a spread of 100k+ values overflows the call stack
		for (const result of results) {
			for (const value of result.episodePnl) {
				episodePnl.push(value);
			}
			for (const value of result.pnlCurve) {
				pnlCurve.push(value);
			}
			failed ||= result.failed;
		}
	}

	return Promise.resolve(
		computeAllResults({
			currentGenome,
			episodePnl,
			pnlCurve,
			failed,
			barsPerYear: barsPerYear(windowSets.flatMap((ws) => ws.validation)),
		})
	);
}

/**
 * Evaluates items one after the other on the calling thread. `fn` is CPU-bound,
 * so there is no parallelism: a generation costs the sum of its genomes, and
 * `TRAINER_TIME_BUDGET_MS` is the real limit on the generations reached.
 * `shouldStop` is tested between two items (never before the first): the
 * results so far are returned, so a budget overrun is bounded to one item.
 */
export async function sequentialEval<TItem, TResult>(
	items: TItem[],
	fn: (item: TItem) => Promise<TResult>,
	shouldStop?: () => boolean
): Promise<TResult[]> {
	const results: TResult[] = [];
	for (const item of items) {
		if (results.length > 0 && shouldStop?.()) {
			break;
		}
		results.push(await fn(item));
		// Macrotask yield: the worker reads its `stop` message (ADR-0044) between genomes.
		await setImmediate();
	}
	return results;
}

export async function evaluateFitness(ctx: {
	population: DeepReadonly<LamarckGenome>[];
	windowSets: WindowSet[];
	backendFactory: BackendFactory;
	telemetry?: GaTelemetry;
	rng?: () => number;
	/** Tested between two genomes: the generation then keeps those evaluated. */
	shouldStop?: () => boolean;
}): Promise<{
	updatedPop: DeepReadonly<LamarckGenome>[];
	objectives: { avgPnl: number; sharpe: number; negFlops: number }[];
	metas: GenomeFitnessMeta[];
}> {
	const { population, windowSets, backendFactory, telemetry, rng } = ctx;
	const evalResults = await sequentialEval(
		population,
		async (genome) => {
			const start = performance.now();
			const result = await evaluateGenomeAllWindows(
				genome,
				windowSets,
				backendFactory,
				telemetry,
				rng
			);
			telemetry?.genomeEvaluated(performance.now() - start);
			return result;
		},
		ctx.shouldStop
	);

	return {
		updatedPop: evalResults.map((result) => result.updatedGenome),
		objectives: evalResults.map((result) => result.objectives),
		metas: evalResults.map((result) => result.meta),
	};
}
