import { getLogger } from "@trading-model/contracts/logger-registry";
import { barsPerYear } from "@trading-model/model-runtime/replay-metrics";
import type { EvaluationResult } from "./evaluation-phase";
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
import { keepHead, type PooledReplay, withHeadOf } from "./shared-trunk";
import type { DeepReadonly } from "./shared-types";
import { deepFreeze } from "./shared-types";
import { trainPhase } from "./training-phase";

function evaluateSingleGenomeOnWindow(
	genome: DeepReadonly<LamarckGenome>,
	windowSet: WindowSet,
	backendFactory: BackendFactory,
	telemetry?: GaTelemetry,
	rng?: () => number,
	pooled?: PooledReplay
): EvaluationResult & { failed: boolean } {
	validateGenomeInputs(genome, windowSet);
	const { symbol } = windowSet;
	const start = symbol ? withHeadOf(genome, symbol) : genome;

	try {
		if (pooled && symbol) {
			Object.assign(pooled, { symbol, genome: start });
		}
		const trainBackend = backendFactory(start, pooled);
		trainPhase({
			backend: trainBackend,
			trainData: windowSet.train,
			genome: start,
			rng,
		});

		// The replay may have trained the heads of other symbols.
		const trained = lamarckianUpdate(
			pooled ? { ...start, heads: pooled.genome.heads } : start,
			trainBackend
		);
		const updatedGenome = deepFreeze(
			symbol ? keepHead(trained, symbol) : trained
		);

		const evalResult = evalPhase({
			genome: updatedGenome,
			validationData: windowSet.validation,
			backendFactory,
		});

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

/** First window of every symbol, then the second of every symbol, and so on. */
function interleaved(windowSets: WindowSet[]): WindowSet[] {
	const seen = new Map<string | undefined, number>();
	return windowSets
		.map((ws) => {
			const rank = seen.get(ws.symbol) ?? 0;
			seen.set(ws.symbol, rank + 1);
			return { ws, rank };
		})
		.sort((left, right) => left.rank - right.rank)
		.map(({ ws }) => ws);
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
	const t0 = Date.now();
	let episodePnl: number[] = [];
	let pnlCurve: number[] = [];
	let failed = false;

	let currentGenome = genome;

	// Only genomes of FEATURE_SHARED_ENCODERS carry encoders.
	const pooled: PooledReplay | undefined =
		genome.network.encoders && windowSets.every((ws) => ws.symbol)
			? { symbol: "", genome }
			: undefined;

	for (const ws of pooled ? interleaved(windowSets) : windowSets) {
		const result = evaluateSingleGenomeOnWindow(
			currentGenome,
			ws,
			backendFactory,
			telemetry,
			rng,
			pooled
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
		// Macrotask yield: the worker reads its `stop` message (ADR-0044) between genomes.
		await new Promise<void>((resolve) => setImmediate(resolve));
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
