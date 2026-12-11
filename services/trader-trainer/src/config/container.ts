import { getLogger } from "@trading-model/contracts/logger-registry";
import { AssetId } from "@trading-model/contracts/wire/signals";
import { inputGroupNames } from "@trading-model/model-runtime/agent/input-mask";
import { SignalBarHistory } from "@trading-model/model-runtime/signals/signal-bar-history";
import { parseCommaSeparated } from "@trading-model/primitives/comma-separated";
import { TradingSymbol } from "@trading-model/primitives/primitives";
import {
	KubernetesLease,
	kubernetesLeaseApi,
} from "@trading-model/runtime-http/kubernetes-lease";
import {
	type LeaderJob,
	Leadership,
	SOLE_INSTANCE_LEASE,
} from "@trading-model/runtime-http/leadership";
import { TrainingLoop } from "../adapters/inbound/scheduler/training-loop";
import { FileModelArtifactStore } from "../adapters/outbound/file-model-artifact-store";
import { ModelPublisher } from "../adapters/outbound/model-publisher";
import { runInWorker } from "../adapters/outbound/training-worker/worker-training-runner";
import { Trainer } from "../application/trainer";
import { DEFAULT_ASSET_COSTS, parseAssets } from "../domain/asset-costs";
import { EvictionPolicy } from "../domain/eviction-policy";
import type { GaTelemetry } from "../domain/genetic-algorithm/ga-telemetry";
import type { SimulatorCosts } from "../domain/genetic-algorithm/rl-backend";
import { MarketDataBuffer } from "../domain/market-data-buffer";
import type { CandleHistoryPort } from "../domain/ports/candle-history.port";
import type { SignalHistoryPort } from "../domain/ports/signal-history.port";
import {
	effectiveFitnessType,
	symbolsPerGeneration,
	type TrainingSettings,
} from "../domain/training-settings";
import type { ENV } from "./env";
import { busClient } from "./message-manager";
import {
	CURRENT_GENERATION,
	DAILY_BAR_ISSUES_TOTAL,
	GENOME_EVALUATION_SECONDS,
	MARKET_DATA_BUFFER_SIZE,
	MARKET_DATA_SYMBOLS,
	QLEARNING_TRAIN_ERRORS,
	STAGNATION_GENERATIONS,
	TRAINING_LEADER,
} from "./metrics";

const PROMETHEUS_GA_TELEMETRY: GaTelemetry = {
	generationStarted(generation) {
		CURRENT_GENERATION.set(generation);
	},
	stagnationUpdated(stagnation) {
		STAGNATION_GENERATIONS.set(stagnation);
	},
	evaluationFailed(reason) {
		QLEARNING_TRAIN_ERRORS.inc({ reason });
	},
	genomeEvaluated(durationMs) {
		GENOME_EVALUATION_SECONDS.observe(durationMs / 1000);
	},
};

/** How far back from the session instant the signal window reaches. */
const SIGNAL_WINDOW_MS = 30 * 24 * 3_600_000;

export function createTraderTrainerContainer(
	settings: typeof ENV,
	history: CandleHistoryPort,
	signalHistory: SignalHistoryPort
) {
	const assets = parseAssets(parseCommaSeparated(settings.TRAINER_ASSETS));
	const dailyCosts = new Map<TradingSymbol, SimulatorCosts>(
		[...assets].map(([asset, type]) => [
			asset,
			{ ...DEFAULT_ASSET_COSTS[type], ...settings.TRAINER_ASSET_COSTS[type] },
		])
	);
	const bars = new SignalBarHistory(signalHistory, assets, (symbol, issue) =>
		DAILY_BAR_ISSUES_TOTAL.inc({ symbol, issue })
	);
	const symbolAssets = new Map(
		parseCommaSeparated(settings.TRAINER_SYMBOL_ASSETS).map((pair) => {
			const [symbol, asset] = pair.split(":");
			return [TradingSymbol.of(symbol), AssetId.parse(asset)];
		})
	);
	const signalKeys = settings.FEATURE_SIGNAL_INPUTS
		? parseCommaSeparated(settings.TRAINER_SIGNAL_FEATURES)
		: [];
	const symbols = [
		...new Set([
			...parseCommaSeparated(settings.TRAINER_SYMBOLS).map((symbol) =>
				TradingSymbol.of(symbol)
			),
			...dailyCosts.keys(),
		]),
	];
	// A shared session has one cost model (ADR-0083): refused here, not at every cycle.
	if (
		settings.FEATURE_SHARED_TRUNK &&
		dailyCosts.size > 0 &&
		dailyCosts.size < symbols.length
	) {
		throw new Error(
			"FEATURE_SHARED_TRUNK cannot mix daily (TRAINER_ASSETS) and intraday (TRAINER_SYMBOLS) symbols"
		);
	}
	const training: TrainingSettings = {
		validationSplit: settings.TRAINER_VALIDATION_SPLIT,
		testSplit: settings.TRAINER_TEST_SPLIT,
		walkForwardFolds: settings.TRAINER_WALK_FORWARD_FOLDS,
		generations: settings.TRAINER_GENERATIONS,
		populationSize: settings.TRAINER_POPULATION_SIZE,
		timeBudgetMs: settings.TRAINER_TIME_BUDGET_MS,
		episodesPerIndividual: settings.TRAINER_EPISODES_PER_INDIVIDUAL,
		fitnessType: effectiveFitnessType(settings),
		observePosition: settings.TRAINER_OBSERVE_POSITION,
		actionSpaceGene: settings.FEATURE_ACTION_SPACE_GENE,
		topologyGenes: settings.FEATURE_TOPOLOGY_GENES,
		eventDriven: settings.FEATURE_EVENT_DRIVEN_DECISIONS,
		seedOffset: settings.TRAINER_SEED_OFFSET,
		inputGroups: settings.FEATURE_INPUT_MASK_GENE
			? inputGroupNames(signalKeys)
			: undefined,
		protectCandleGroup: settings.TRAINER_INPUT_MASK_PROTECT_CANDLE,
		sectorManager: settings.FEATURE_SECTOR_MANAGER,
		allocator: settings.FEATURE_ALLOCATOR,
		symbolsPerGeneration: settings.FEATURE_SHARED_TRUNK
			? symbolsPerGeneration(
					settings.TRAINER_SHARED_TRUNK_SYMBOLS_PER_GENERATION,
					symbols.length
				)
			: undefined,
	};

	const dataBuffer = new MarketDataBuffer({
		maxSize: settings.TRAINER_DATA_WINDOW,
		maxMemoryBytes: 512 * 1024 * 1024,
		evictionPolicy: EvictionPolicy.Lru,
		signalKeys,
		onInconsistentCandle: (symbol) =>
			DAILY_BAR_ISSUES_TOTAL.inc({ symbol, issue: "ohlc_inconsistent" }),
		onDataAdded: (symbol, candleCount, symbolCount) => {
			MARKET_DATA_BUFFER_SIZE.set({ symbol: String(symbol) }, candleCount);
			MARKET_DATA_SYMBOLS.set(symbolCount);
		},
	});
	const instanceId = settings.INSTANCE_ID;
	const publisher = new ModelPublisher(busClient, {
		trainerId: "trader-trainer",
		instanceId,
	});
	const models = new FileModelArtifactStore({
		root: settings.TRAINER_MODEL_DIR,
		retention: settings.TRAINER_MODEL_RETENTION,
		promoted: new Set(parseCommaSeparated(settings.PROMOTED_MODELS)),
	});
	const trainer = new Trainer(dataBuffer, {
		settings: training,
		publisher,
		telemetry: PROMETHEUS_GA_TELEMETRY,
		dailyCosts: (symbol) => dailyCosts.get(symbol),
		models,
		instanceId,
		// Training is CPU-bound: off the thread that serves the API (issue #508).
		runner: runInWorker,
		sectorOf: async (symbol) => {
			const id = symbolAssets.get(symbol) ?? symbol;
			const asset = (await signalHistory.assets()).find(
				(item) => item.id === id
			);
			if (!asset) {
				getLogger().warn(
					"No sector in the scraper registry: no sector manager",
					{
						context: { symbol, assetId: id },
					}
				);
			}
			return asset && `${asset.assetType}.${asset.sector}`;
		},
	});
	const trainingLoop = new TrainingLoop(
		trainer,
		dataBuffer,
		{
			loadWindow: (symbol, at, size) =>
				(dailyCosts.has(symbol) ? bars : history).loadWindow(symbol, at, size),
		},
		training,
		{
			history: signalHistory,
			assets: symbolAssets,
			windowMs: SIGNAL_WINDOW_MS,
		},
		new Set(dailyCosts.keys()),
		settings.FEATURE_SHARED_TRUNK ? symbols : undefined
	);
	return { symbols, dataBuffer, trainer, models, trainingLoop };
}

interface TrainingLeadershipSettings {
	/** Empty: no election, this instance trains. */
	TRAINER_LEASE_NAME: string;
	/** Holder identity in the Lease (the pod name in Kubernetes). */
	INSTANCE_ID: string;
}

/**
 * The training loop behind the trainer leadership (ADR-0058): it runs only
 * while this instance holds the Lease TRAINER_LEASE_NAME, or always without
 * one. Every instance serves the read routes either way.
 */
export function createTrainingLeadership(
	settings: TrainingLeadershipSettings,
	training: LeaderJob
): Leadership {
	let lease: ConstructorParameters<typeof Leadership>[0] = SOLE_INSTANCE_LEASE;
	if (settings.TRAINER_LEASE_NAME) {
		getLogger().info("Trainer leader election enabled", {
			context: {
				lease: settings.TRAINER_LEASE_NAME,
				identity: settings.INSTANCE_ID,
			},
		});
		lease = new KubernetesLease(
			settings.INSTANCE_ID,
			kubernetesLeaseApi(settings.TRAINER_LEASE_NAME)
		);
	}
	return new Leadership(
		lease,
		training,
		(leader) => TRAINING_LEADER.set(leader),
		"Trainer"
	);
}
