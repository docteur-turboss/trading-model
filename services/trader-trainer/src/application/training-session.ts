import { getLogger } from "@trading-model/contracts/logger-registry";
import { DEFAULT_MAX_EXPOSURE_FRACTION } from "@trading-model/model-runtime/env/wallet-config";
import { barsPerYear } from "@trading-model/model-runtime/replay-metrics";
import type { PositiveInt } from "@trading-model/primitives/primitives";
import { DurationMs } from "@trading-model/primitives/primitives";
import {
	ALLOCATOR_LEVERAGE_LIMITS,
	ALLOCATOR_RISK_LIMITS,
	runAllocatorSession,
} from "../domain/genetic-algorithm/allocator";
import { runAnalystSession } from "../domain/genetic-algorithm/analyst";
import { evalPhase } from "../domain/genetic-algorithm/evaluation-phase";
import { computeAllResults } from "../domain/genetic-algorithm/evaluation-utils";
import { createDefaultGenome } from "../domain/genetic-algorithm/factory";
import { GeneticAlgorithmRunner } from "../domain/genetic-algorithm/ga-runner";
import type { GaTelemetry } from "../domain/genetic-algorithm/ga-telemetry";
import type {
	GenerationContext,
	WindowSet,
} from "../domain/genetic-algorithm/generation-types";
import type {
	GAControlGenome,
	GenomeFitnessMeta,
	LamarckGenome,
} from "../domain/genetic-algorithm/genome";
import {
	type BackendFactory,
	makeSeededBackendFactory,
} from "../domain/genetic-algorithm/rl-backend";
import { runManagerSession } from "../domain/genetic-algorithm/sector-manager";
import { weightsOf } from "../domain/genetic-algorithm/shared-trunk";
import type { DeepReadonly } from "../domain/genetic-algorithm/shared-types";
import type { TrainingSettings } from "../domain/training-settings";

export interface TrainingSessionResult {
	bestGenome: DeepReadonly<LamarckGenome>;
	bestFitness: number;
	bestFitnessMeta?: GenomeFitnessMeta;
	generation: number;
	/** Input masks of the final population (FEATURE_INPUT_MASK_GENE). */
	inputMasks?: boolean[][];
	/** FEATURE_SHARED_TRUNK: weights (trunk + own head) and test score of each symbol of the group. */
	symbols?: Record<
		string,
		{ weights: Float32Array; bestFitnessMeta?: GenomeFitnessMeta }
	>;
}

/**
 * Runs one training session. The in-process default blocks the caller's event
 * loop; the composition root injects the worker-thread runner (issue #508).
 */
export type TrainingRunner = (
	windowSets: WindowSet[],
	settings: TrainingSettings,
	telemetry?: GaTelemetry,
	/** Aborted: the session ends after the genome being evaluated (ADR-0044). */
	signal?: AbortSignal
) => Promise<TrainingSessionResult>;

export const runInProcess: TrainingRunner = (
	windowSets,
	settings,
	telemetry,
	signal
) =>
	settings.allocatorSectors
		? runAllocatorSession(
				settings.allocatorSectors.map((sector, idx, all) => {
					const from = all
						.slice(0, idx)
						.reduce((sum, item) => sum + item.analysts.length, 0);
					return {
						...sector,
						windowSets: windowSets.slice(from, from + sector.analysts.length),
					};
				}),
				{
					maxExposureFraction: DEFAULT_MAX_EXPOSURE_FRACTION,
					maxConcentration: 1,
					...ALLOCATOR_RISK_LIMITS,
					...(settings.allocatorLeverage && ALLOCATOR_LEVERAGE_LIMITS),
				},
				settings,
				signal,
				settings.allocatorEvents
			)
		: settings.sectorAnalysts
			? runManagerSession(windowSets, settings.sectorAnalysts, settings, signal)
			: settings.analyst
				? runAnalystSession(windowSets, settings, signal)
				: new TrainingSession(windowSets, settings, telemetry, signal).run();

class TrainingSession {
	constructor(
		private readonly _windowSets: WindowSet[],
		private readonly _settings: TrainingSettings,
		private readonly _telemetry?: GaTelemetry,
		private readonly _signal?: AbortSignal
	) {}

	async run(): Promise<TrainingSessionResult> {
		let lastCtx: GenerationContext | null = null;

		const initialControl = this._buildInitialControl();
		const runner = new GeneticAlgorithmRunner({
			windowSets: this._windowSets,
			backendFactory: this._backendFactory(initialControl.seeding.networkSeed),
			initialControl,
			onGeneration: (ctx) => {
				lastCtx = ctx;
				getLogger().info("Generation completed", {
					context: {
						generation: ctx.generation,
						bestFitness: ctx.bestFitness,
						avgFitness: ctx.avgFitness,
						archiveSize: ctx.archive.length,
						stagnation: ctx.stagnation,
						elapsedSec: ctx.elapsedMs / 1000,
					},
				});
			},
			telemetry: this._telemetry,
			signal: this._signal,
			eventDriven: this._settings.eventDriven,
			inputGroups: this._settings.inputGroups,
			protectCandleGroup: this._settings.protectCandleGroup,
			symbolsPerGeneration: this._settings.symbolsPerGeneration,
		});

		const bestGenome = await runner.run();
		// Fitness and metrics of the published genome itself, not of the best
		// scalar seen during the run (which may sit off the Pareto front).
		const published = runner.processor.archiveBest;
		const ctx = lastCtx as GenerationContext | null;
		const selectionMeta = published?.meta ?? ctx?.bestFitnessMeta;
		return {
			bestGenome,
			bestFitness: published?.fitness ?? ctx?.bestFitness ?? 0,
			bestFitnessMeta: this._testMeta(bestGenome) ?? selectionMeta,
			generation: runner.processor.generation,
			symbols: this._symbolResults(bestGenome),
			inputMasks: (ctx?.population ?? []).flatMap((genome) =>
				genome.network.inputMask ? [[...genome.network.inputMask]] : []
			),
		};
	}

	private _symbolResults(
		genome: DeepReadonly<LamarckGenome>
	): TrainingSessionResult["symbols"] {
		const symbols = new Set(this._windowSets.flatMap((ws) => ws.symbol ?? []));
		if (symbols.size === 0 || !genome.trainedWeights) {
			return undefined;
		}
		return Object.fromEntries(
			[...symbols].map((symbol) => {
				const weights = weightsOf(genome, symbol);
				const own = { ...genome, trainedWeights: weights };
				const windows = this._windowSets.filter((ws) => ws.symbol === symbol);
				return [
					symbol,
					{ weights, bestFitnessMeta: this._testMeta(own, windows) },
				];
			})
		);
	}

	/**
	 * Scores the published genome once on the test segment, which the training
	 * and the selection never read (ADR-0068). Undefined without a test segment.
	 */
	private _testMeta(
		genome: DeepReadonly<LamarckGenome>,
		windowSets = this._windowSets
	): GenomeFitnessMeta | undefined {
		const test = windowSets[windowSets.length - 1]?.test;
		if (!test?.length) {
			return undefined;
		}
		const t0 = Date.now();
		const pnl = evalPhase({
			genome,
			validationData: test,
			greedy: true,
			backendFactory: this._backendFactory(
				genome.gaControl.seeding.networkSeed
			),
		});
		const { meta } = computeAllResults({
			currentGenome: genome,
			...pnl,
			failed: false,
			t0,
			barsPerYear: barsPerYear(test),
		});
		return { ...meta, evaluatedOn: "test" };
	}

	private _buildInitialControl(): GAControlGenome {
		const defaultControl = createDefaultGenome("ctrl").gaControl;
		const offset = this._settings.seedOffset ?? 0;
		return {
			...defaultControl,
			seeding: {
				envSeed: defaultControl.seeding.envSeed + offset,
				mutationSeed: defaultControl.seeding.mutationSeed + offset,
				networkSeed: defaultControl.seeding.networkSeed + offset,
			},
			population: {
				...defaultControl.population,
				size: this._settings.populationSize as PositiveInt,
			},
			termination: {
				...defaultControl.termination,
				maxGenerations: this._settings.generations as PositiveInt,
				timeBudgetMs: DurationMs.of(this._settings.timeBudgetMs),
			},
			evaluation: {
				...defaultControl.evaluation,
				episodesPerIndividual: this._settings
					.episodesPerIndividual as PositiveInt,
			},
			fitnessType: this._settings.fitnessType,
			...(this._settings.actionSpaceGene && { actionSetGene: true }),
			...(this._settings.topologyGenes && { topologyGene: true }),
			...(this._settings.encoderGenes && { encoderGene: true }),
		};
	}

	private _backendFactory(networkSeed: number): BackendFactory {
		return makeSeededBackendFactory(networkSeed, {
			observePosition: this._settings.observePosition ?? true,
			costs: this._settings.costs,
		});
	}
}
