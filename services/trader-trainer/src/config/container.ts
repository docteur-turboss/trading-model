import { getLogger } from "@trading-model/contracts/logger-registry";
import { AssetId } from "@trading-model/contracts/wire/signals";
import { inputGroupNames } from "@trading-model/model-runtime/agent/input-mask";
import { ScraperClient } from "@trading-model/model-runtime/model-api/scraper-client";
import { ScraperSignalHistory } from "@trading-model/model-runtime/signals/scraper-signal-history";
import { SignalBarHistory } from "@trading-model/model-runtime/signals/signal-bar-history";
import { parseCommaSeparated } from "@trading-model/primitives/comma-separated";
import { TradingSymbol } from "@trading-model/primitives/primitives";
import { buildTlsFromEnv } from "@trading-model/runtime-http/config/tls-paths";
import { TrainingLoop } from "../adapters/inbound/scheduler/training-loop";
import { FileModelArtifactStore } from "../adapters/outbound/file-model-artifact-store";
import { ModelPublisher } from "../adapters/outbound/model-publisher";
import { ScraperCandleHistory } from "../adapters/outbound/scraper-candle-history";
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
import { busClient } from "./bus-client";
import type { ENV } from "./env";
import {
	CURRENT_GENERATION,
	DAILY_BAR_ISSUES_TOTAL,
	GENOME_EVALUATION_SECONDS,
	MARKET_DATA_BUFFER_SIZE,
	MARKET_DATA_SYMBOLS,
	QLEARNING_TRAIN_ERRORS,
	STAGNATION_GENERATIONS,
	TIME_BUDGET_STOPS_TOTAL,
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
	timeBudgetExceeded() {
		TIME_BUDGET_STOPS_TOTAL.inc();
	},
};

/** How far back from the session instant the signal window reaches. */
const SIGNAL_WINDOW_MS = 30 * 24 * 3_600_000;

export function createTraderTrainerContainer(
	settings: typeof ENV,
	history: CandleHistoryPort = new ScraperCandleHistory(
		new ScraperClient(buildTlsFromEnv(settings))
	),
	signalHistory: SignalHistoryPort = new ScraperSignalHistory(
		buildTlsFromEnv(settings)
	)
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
		encoderGenes: settings.FEATURE_SHARED_ENCODERS,
		eventDriven:
			settings.FEATURE_EVENT_DRIVEN_DECISIONS &&
			(settings.FEATURE_EXTRA_EVENT_DETECTORS &&
			settings.FEATURE_MARKET_INPUT_GROUPS
				? settings.FEATURE_ANCHORED_EVENT_DECISIONS
					? "anchored+extended"
					: "extended"
				: settings.FEATURE_ANCHORED_EVENT_DECISIONS
					? "anchored"
					: true),
		seedOffset: settings.TRAINER_SEED_OFFSET,
		inputGroups: settings.FEATURE_INPUT_MASK_GENE
			? inputGroupNames(signalKeys, settings.FEATURE_MARKET_INPUT_GROUPS)
			: undefined,
		protectCandleGroup: settings.TRAINER_INPUT_MASK_PROTECT_CANDLE,
		sectorManager: settings.FEATURE_SECTOR_MANAGER,
		signalVector: settings.FEATURE_ANALYST_SIGNAL_VECTOR,
		allocator: settings.FEATURE_ALLOCATOR,
		allocatorLeverage: settings.FEATURE_ALLOCATOR_LEVERAGE,
		allocatorEvents: settings.FEATURE_ALLOCATOR_EVENTS,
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
		marketGroups: settings.FEATURE_MARKET_INPUT_GROUPS,
		onInconsistentCandle: (symbol) =>
			DAILY_BAR_ISSUES_TOTAL.inc({ symbol, issue: "ohlc_inconsistent" }),
		onDataAdded: (symbol, candleCount, symbolCount) => {
			MARKET_DATA_BUFFER_SIZE.set({ symbol: String(symbol) }, candleCount);
			MARKET_DATA_SYMBOLS.set(symbolCount);
		},
	});
	const instanceId = settings.INSTANCE_ID;
	const publisher = new ModelPublisher(busClient);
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
	const trainingLoop = new TrainingLoop({
		trainer,
		dataBuffer,
		history: {
			loadWindow: (symbol, at, size) =>
				(dailyCosts.has(symbol) ? bars : history).loadWindow(symbol, at, size),
			newestClose: (symbol, at, maxAgeMs) =>
				history.newestClose(symbol, at, maxAgeMs),
			marketRecords: (symbol, from, to) =>
				history.marketRecords(symbol, from, to),
		},
		windowing: training,
		signals: {
			history: signalHistory,
			assets: symbolAssets,
			windowMs: SIGNAL_WINDOW_MS,
		},
		daily: new Set(dailyCosts.keys()),
		sharedTrunk: settings.FEATURE_SHARED_TRUNK ? symbols : undefined,
	});
	return { symbols, dataBuffer, trainer, models, trainingLoop };
}
