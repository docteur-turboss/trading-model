import { setImmediate } from "node:timers/promises";
import { AGENT_STATE_DIM } from "@trading-model/model-runtime/agent/agent-state";
import { makePRNG } from "@trading-model/model-runtime/prng";
import {
	evaluateFitness,
	evaluateGenomeAllWindows,
} from "./evaluation-pipeline";
import { createDefaultGenome } from "./factory";
import { type GaTelemetry, NoopGaTelemetry } from "./ga-telemetry";
import type {
	GARunnerConfig,
	GenerationContext,
	WindowSet,
} from "./generation-types";
import type { GAControlGenome, LamarckGenome, PopMember } from "./genome";
import { adaptGAControl } from "./genome-control";
import { createOffspring, selectElites } from "./offspring-factory";
import { type ArchiveBest, ParetoArchive } from "./pareto/archive";
import type { ObjectiveVector } from "./pareto/domination";
import type { PopulationMeta } from "./pareto/nsga2";
import { buildParetoFronts, sortPopulation } from "./pareto-processor";
import { createInitialPopulation } from "./population-builder";
import { encoded } from "./rl-backend";
import { rotatingWindowSets } from "./shared-trunk";
import { type DeepReadonly, deepFreeze } from "./shared-types";
import { StagnationTracker } from "./stagnation-tracker";

export class GenerationProcessor {
	private _population: DeepReadonly<LamarckGenome>[] = [];
	private _generation = 0;
	private _archive: ParetoArchive;
	private _stagnationTracker = new StagnationTracker();
	private _finalBest: ArchiveBest | undefined;
	private readonly _telemetry: GaTelemetry;

	constructor(private readonly _cfg: GARunnerConfig) {
		this._telemetry = _cfg.telemetry ?? NoopGaTelemetry;
		this._archive = this._newArchive();
	}

	/** True when a generation reads only a subset of the symbols (k < N). */
	private _rotates(): boolean {
		const all = this._cfg.windowSets;
		return (
			rotatingWindowSets(all, this._cfg.symbolsPerGeneration, 0, 1) !== all
		);
	}

	private _newArchive(): ParetoArchive {
		return new ParetoArchive(this._rotates());
	}

	get population(): DeepReadonly<LamarckGenome>[] {
		return this._population;
	}
	get generation(): number {
		return this._generation;
	}
	/** Front member with the highest fitness: the genome a run publishes. */
	get archiveBest(): ArchiveBest | undefined {
		return this._finalBest ?? this._archive.best();
	}
	get lastBestGenome(): DeepReadonly<LamarckGenome> | undefined {
		return this.archiveBest?.genome;
	}

	initialise(baseControl?: Partial<GAControlGenome>): void {
		const ctrl = deepFreeze({
			...createDefaultGenome("base").gaControl,
			...baseControl,
		} as GAControlGenome);
		const step = this._cfg.windowSets[0]?.train[0];
		this._population = createInitialPopulation(
			ctrl,
			this._cfg.eventDriven,
			step && encoded(step.features).length + AGENT_STATE_DIM,
			this._cfg.inputGroups?.length
		);
		this._generation = 0;
		this._finalBest = undefined;
		this._archive = this._newArchive();
		this._stagnationTracker = new StagnationTracker();
	}

	/**
	 * With a rotating subset (k < N), archive fitnesses come from different
	 * symbol slices and are not comparable: score every front member on all
	 * symbols and publish the best of those (ADR-0076 step 1). Once the signal
	 * is aborted or the time budget counted from `startTime` is spent, no
	 * further member is scored.
	 */
	async selectOnAllSymbols(startTime = Date.now()): Promise<void> {
		const all = this._cfg.windowSets;
		const members = this._archive.members;
		if (!this._rotates() || members.length === 0) {
			return;
		}
		const rng = makePRNG(members[0].gaControl.seeding.mutationSeed);
		let best: ArchiveBest | undefined;
		for (const member of members) {
			const { timeBudgetMs } = member.gaControl.termination;
			if (
				best &&
				(this._cfg.signal?.aborted || Date.now() - startTime >= timeBudgetMs)
			) {
				break;
			}
			const { updatedGenome, meta } = await evaluateGenomeAllWindows(
				member,
				all,
				this._cfg.backendFactory,
				this._telemetry,
				rng
			);
			if (!best || meta.efficiencyScore > best.fitness) {
				best = { genome: updatedGenome, fitness: meta.efficiencyScore, meta };
			}
			// Macrotask yield: the worker reads its `stop` message (ADR-0044).
			await setImmediate();
		}
		this._finalBest = best;
	}

	async runGeneration(startTime?: number): Promise<GenerationContext> {
		this._generation++;
		this._telemetry.generationStarted(this._generation);
		const ctrl = this._population[0].gaControl;
		const rng = makePRNG(ctrl.seeding.mutationSeed + this._generation);
		const evalResult = await evaluateFitness({
			population: this._population,
			windowSets: rotatingWindowSets(
				this._cfg.windowSets,
				this._cfg.symbolsPerGeneration,
				this._cfg.initialControl?.seeding?.networkSeed ?? 0,
				this._generation
			) as WindowSet[],
			backendFactory: this._cfg.backendFactory,
			telemetry: this._telemetry,
			rng,
			shouldStop: () =>
				this._cfg.signal?.aborted === true ||
				Date.now() - (startTime ?? Date.now()) >= ctrl.termination.timeBudgetMs,
		});
		const paretoResult = buildParetoFronts(
			evalResult.updatedPop,
			evalResult.objectives,
			evalResult.metas
		);
		this._updateArchive(
			paretoResult.popWithMeta,
			evalResult.objectives,
			paretoResult.popMeta
		);
		const newCtrl = adaptGAControl(
			ctrl,
			this._stagnationTracker.efficiencyHistory,
			this._stagnationTracker.stagnation
		);
		const bestMeta = this._stagnationTracker.track(
			paretoResult.popWithMeta,
			paretoResult.avgFit
		);
		const ranked = sortPopulation(
			paretoResult.popWithMeta,
			paretoResult.popMeta
		);
		this._population = [
			...selectElites(ranked, newCtrl),
			...createOffspring({
				ranked,
				newCtrl,
				ctrl,
				rng,
				generation: this._generation,
				protectCandleGroup: this._cfg.protectCandleGroup,
			}),
		];
		const ctx: GenerationContext = {
			generation: this._generation,
			population: this._population,
			archive: this._archive.members,
			bestFitness: this._stagnationTracker.bestFitness,
			bestFitnessMeta: bestMeta,
			avgFitness: paretoResult.avgFit,
			elapsedMs: Date.now() - (startTime ?? Date.now()),
			stagnation: this._stagnationTracker.stagnation,
			gaControl: newCtrl,
		};
		this._cfg.onGeneration?.(ctx);
		this._telemetry.stagnationUpdated(ctx.stagnation);
		this._telemetry.bestFitnessUpdated?.(ctx.bestFitness);
		return ctx;
	}

	private _updateArchive(
		popWithMeta: PopMember[],
		objectives: ObjectiveVector[],
		popMeta: PopulationMeta
	): void {
		const frontIdx = popMeta.paretoRank.flatMap((rank, idx) =>
			rank === 0 ? [idx] : []
		);
		this._archive.update(
			frontIdx.map((idx) => popWithMeta[idx].genome),
			frontIdx.map((idx) => objectives[idx]),
			frontIdx.map((idx) => ({
				fitness: popWithMeta[idx].fitness,
				meta: popWithMeta[idx].fitnessMeta,
			}))
		);
	}
}
