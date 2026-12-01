/**
 * EvaluationPipeline: Orchestrates RL training and evaluation phases.
 * Trains each genome on its own experience (training-phase), keeps the
 * trained weights (Lamarckian update), then scores it on the wallet PnL of the
 * validation data (evaluation-phase).
 */

import { getLogger } from "@trading-model/contracts/logger-registry";
import { barsPerYear } from "@trading-model/model-runtime/replay-metrics";
import type {
	EvaluationResult,
	GenomeEvaluationContext,
} from "./evaluation-phase";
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
import { keepHead, withHeadOf } from "./shared-trunk";
import type { DeepReadonly } from "./shared-types";
import { deepFreeze } from "./shared-types";
import { trainPhase } from "./training-phase";

export type { GenomeFitnessMeta };

/**
 * Evaluate a single genome on a single window set.
 * Pure function (no side effects): returns new genome + scores.
 */
function evaluateSingleGenomeOnWindow(
	genome: DeepReadonly<LamarckGenome>,
	windowSet: WindowSet,
	backendFactory: BackendFactory,
	telemetry?: GaTelemetry,
	rng?: () => number
): EvaluationResult & { failed: boolean } {
	validateGenomeInputs(genome, windowSet);
	const { symbol } = windowSet;
	const start = symbol ? withHeadOf(genome, symbol) : genome;

	try {
		const trainBackend = backendFactory(start);
		trainPhase({
			backend: trainBackend,
			trainData: windowSet.train,
			genome: start,
			rng,
		});

		const trained = lamarckianUpdate(start, trainBackend);
		const updatedGenome = deepFreeze(
			symbol ? keepHead(trained, symbol) : trained
		);

		const evalCtx: GenomeEvaluationContext = {
			genome: updatedGenome,
			validationData: windowSet.validation,
			backendFactory,
		};
		const evalResult = evalPhase(evalCtx);

		validateEvalResult(evalResult);

		return { updatedGenome, ...evalResult, failed: false };
	} catch (err) {
		const reason = err instanceof Error ? err.message : "unknown";
		telemetry?.evaluationFailed(reason);
		getLogger().error("Genome evaluation failed", {
			context: { reason },
		});
		return {
			updatedGenome: genome,
			episodePnl: [],
			pnlCurve: [],
			failed: true,
		};
	}
}

/**
 * Evaluate a single genome across all window sets:
 * - Train phase on each window's training data
 * - Eval phase on each window's validation data (wallet PnL, not shaped reward)
 * - Lamarckian weight persistence across windows
 * - Returns updated genome + fitness meta + objectives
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
	const t0 = Date.now();
	let episodePnl: number[] = [];
	let pnlCurve: number[] = [];
	let failed = false;

	let currentGenome = genome;

	for (const ws of windowSets) {
		const result = evaluateSingleGenomeOnWindow(
			currentGenome,
			ws,
			backendFactory,
			telemetry,
			rng
		);
		currentGenome = result.updatedGenome;
		// concat, not push(...): a spread of 100k+ values overflows the call stack
		episodePnl = episodePnl.concat(result.episodePnl);
		pnlCurve = pnlCurve.concat(result.pnlCurve);
		failed ||= result.failed;
	}

	return Promise.resolve(
		computeAllResults({
			currentGenome,
			episodePnl,
			pnlCurve,
			failed,
			t0,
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
		// Macrotask yield: the worker reads its `stop` message (ADR-0058) between genomes.
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	return results;
}

interface EvaluateFitnessContext {
	population: DeepReadonly<LamarckGenome>[];
	windowSets: WindowSet[];
	backendFactory: BackendFactory;
	telemetry?: GaTelemetry;
	rng?: () => number;
	/** Tested between two genomes: the generation then keeps those evaluated. */
	shouldStop?: () => boolean;
}

function _makeEvalFn(
	windowSets: WindowSet[],
	backendFactory: BackendFactory,
	telemetry?: GaTelemetry,
	rng?: () => number
): (
	genome: DeepReadonly<LamarckGenome>
) => ReturnType<typeof evaluateGenomeAllWindows> {
	return async (genome: DeepReadonly<LamarckGenome>) => {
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
	};
}

export async function evaluateFitness(ctx: EvaluateFitnessContext): Promise<{
	updatedPop: DeepReadonly<LamarckGenome>[];
	objectives: { avgPnl: number; sharpe: number; negFlops: number }[];
	metas: GenomeFitnessMeta[];
}> {
	const { population, windowSets, backendFactory, telemetry, rng, shouldStop } =
		ctx;
	const evalResults = await sequentialEval(
		population,
		_makeEvalFn(windowSets, backendFactory, telemetry, rng),
		shouldStop
	);

	return {
		updatedPop: evalResults.map((result) => result.updatedGenome),
		objectives: evalResults.map((result) => result.objectives),
		metas: evalResults.map((result) => result.meta),
	};
}
