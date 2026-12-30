import {
	encoderLayout,
	encoderWeights,
} from "@trading-model/model-runtime/neural-network/encoder-layout";
import { Fitness, NonNegativeInt } from "@trading-model/primitives/primitives";
import type { WindowSet } from "../domain/genetic-algorithm/generation-types";
import type { LamarckGenome } from "../domain/genetic-algorithm/genome";
import type { DeepReadonly } from "../domain/genetic-algorithm/shared-types";
import { buildSummary } from "../domain/genome-summary-builder";
import type { TradingSymbol } from "../domain/market-data-types";
import type { ModelComponent } from "../domain/model-artifact";
import type { StoredModelRef } from "../domain/ports/model-publisher.port";
import type { TrainingSessionResult } from "../domain/ports/training-runner.port";
import type { BestAgentSummary } from "../domain/training-state";
import type { ModelArtifactService } from "./model-artifact-service";
import type { TrainerDeps } from "./trainer";
import type { TrainingTracker } from "./training-progress";

/** Analyst, sector and allocator models trained after an asset model (ADR-0076). */
export class SectorHierarchy {
	/** FEATURE_SECTOR_MANAGER: newest stored analyst of each symbol, its sector and newest fold. */
	// shortcut: in memory only, a restart forgets the analysts until each is retrained; rebuild from the store if sectors must train right after a restart.
	// shortcut: keeps one full fold per symbol (every MarketStep, ~tens of MB intraday) and copies the sector's folds to the worker at each manager session; revisit beyond a few intraday symbols or before the #3856 measure.
	private readonly _analysts = new Map<
		TradingSymbol,
		{
			sector: string;
			genome: DeepReadonly<LamarckGenome>;
			component: ModelComponent;
			windowSet: WindowSet;
		}
	>();
	/** FEATURE_ALLOCATOR: newest stored manager of each sector, over the analysts it was trained on. */
	// shortcut: in memory only, as `_analysts`.
	private readonly _managers = new Map<
		string,
		{
			genome: DeepReadonly<LamarckGenome>;
			component: ModelComponent;
			members: { genome: DeepReadonly<LamarckGenome>; windowSet: WindowSet }[];
		}
	>();

	constructor(
		private readonly _deps: TrainerDeps,
		private readonly _artifacts: ModelArtifactService,
		/** Publishes a stored model, kept for a retry until it succeeds. */
		private readonly _publish: (
			symbol: TradingSymbol,
			summary: BestAgentSummary,
			ref: StoredModelRef
		) => Promise<void>,
		private readonly _progress: TrainingTracker
	) {}

	/**
	 * FEATURE_SECTOR_MANAGER (ADR-0076 §3): trains the analysts of `symbol` on
	 * the same windows, stores and publishes the best as `analyst.<symbol>`.
	 * Leaves the trading model's snapshot and metrics untouched.
	 */
	async train(
		symbol: TradingSymbol,
		windowSets: WindowSet[],
		signal: AbortSignal
	): Promise<void> {
		this._progress.stage("analyst");
		const result = await this._deps.runner(
			windowSets,
			{ ...this._deps.settings, analyst: true },
			this._progress.telemetry(),
			signal
		);
		const component = await this._storeComposite(
			symbol,
			result,
			windowSets,
			undefined,
			{ role: "analyst", symbol: `analyst.${symbol}` }
		);
		if (!component) {
			return;
		}
		const sector = await this._deps.sectorOf?.(symbol);
		if (!sector) {
			return;
		}
		const windowSet = windowSets[windowSets.length - 1];
		this._analysts.set(symbol, {
			sector,
			genome: result.bestGenome,
			component,
			windowSet,
		});
		await this._completeSector(symbol, sector, windowSet, signal);
	}

	/**
	 * FEATURE_SECTOR_MANAGER (ADR-0076 §4): trains the manager of `sector` over
	 * the newest analyst of each of its symbols, frozen, then stores and
	 * publishes it as `sector.<sector>` naming those exact analyst versions.
	 */
	private async _completeSector(
		symbol: TradingSymbol,
		sector: string,
		windowSet: WindowSet,
		signal: AbortSignal
	): Promise<void> {
		const members = [...this._analysts.values()].filter(
			(analyst) => analyst.sector === sector
		);
		this._progress.stage("sector", sector);
		const result = await this._deps.runner(
			members.map((analyst) => analyst.windowSet),
			{
				...this._deps.settings,
				sectorAnalysts: members.map((analyst) => analyst.genome),
			},
			this._progress.telemetry(),
			signal
		);
		const component = await this._storeComposite(
			symbol,
			result,
			[windowSet],
			members.map((analyst) => analyst.component),
			{ role: "sector", symbol: `sector.${sector}` }
		);
		if (!(component && this._deps.settings.allocator)) {
			return;
		}
		this._managers.set(sector, {
			genome: result.bestGenome,
			component,
			members,
		});
		if (this._managers.size >= 2 && !signal.aborted) {
			await this._completeAllocator(symbol, windowSet, signal);
		}
	}

	/**
	 * FEATURE_ALLOCATOR (ADR-0076 §5): trains the allocator over the newest
	 * manager of each sector, frozen with its analysts, then stores and
	 * publishes it as `allocator.default` naming those exact manager versions.
	 */
	private async _completeAllocator(
		symbol: TradingSymbol,
		windowSet: WindowSet,
		signal: AbortSignal
	): Promise<void> {
		const sectors = [...this._managers.values()];
		this._progress.stage("allocator");
		const result = await this._deps.runner(
			sectors.flatMap((sector) =>
				sector.members.map((member) => member.windowSet)
			),
			{
				...this._deps.settings,
				allocatorSectors: sectors.map((sector) => ({
					analysts: sector.members.map((member) => member.genome),
					manager: sector.genome,
				})),
			},
			this._progress.telemetry(),
			signal
		);
		await this._storeComposite(
			symbol,
			result,
			[windowSet],
			sectors.map((sector) => sector.component),
			{ role: "allocator", symbol: "allocator.default" }
		);
	}

	/**
	 * FEATURE_SHARED_ENCODERS (ADR-0076 §7): stores and publishes each encoder of
	 * the best genome as `encoder.<group>`; returns the components an asset model
	 * names, immutable: a later encoder is a new version, no published model changes.
	 */
	async publishEncoders(
		symbol: TradingSymbol,
		result: TrainingSessionResult,
		windowSets: WindowSet[],
		groupNames: readonly string[]
	): Promise<ModelComponent[]> {
		const { bestGenome } = result;
		const layout = encoderLayout(bestGenome);
		if (!(layout && bestGenome.trainedWeights)) {
			return [];
		}
		const components: ModelComponent[] = [];
		for (const [group, weights] of encoderWeights(
			layout,
			bestGenome.trainedWeights as Float32Array
		)) {
			const name = (groupNames[group] ?? String(group)).replace(
				/[^A-Za-z0-9_.-]/g,
				"-"
			);
			const component = await this._storeComposite(
				symbol,
				{ ...result, bestGenome: { ...bestGenome, trainedWeights: weights } },
				windowSets,
				undefined,
				{ role: "encoder", symbol: `encoder.${name}` }
			);
			if (component) {
				components.push(component);
			}
		}
		return components;
	}

	/** Stores and publishes an analyst, sector or allocator model under its group id; returns the component naming it, undefined if not stored. */
	private async _storeComposite<
		Role extends NonNullable<StoredModelRef["role"]>,
	>(
		symbol: TradingSymbol,
		result: TrainingSessionResult,
		windowSets: WindowSet[],
		components: ModelComponent[] | undefined,
		as: { role: Role; symbol: string }
	): Promise<(Omit<ModelComponent, "role"> & { role: Role }) | undefined> {
		const fitness = Fitness.of(result.bestFitness);
		const summary = buildSummary(result.bestGenome, fitness);
		const stored = await this._artifacts.store(
			{
				success: true,
				symbol,
				bestGenome: result.bestGenome,
				bestFitness: fitness,
				bestFitnessMeta: result.bestFitnessMeta,
				generation: NonNegativeInt.of(result.generation),
				allocation: result.allocation,
			},
			windowSets,
			summary,
			components,
			as
		);
		if (!stored) {
			return;
		}
		const id = as.symbol as TradingSymbol;
		await this._publish(id, summary, stored.ref);
		const { version, sha256 } = stored.ref;
		return { role: as.role, id, symbol: id, version, sha256 };
	}
}
