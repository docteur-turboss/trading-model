import type { CandleData } from "@trading-model/contracts/market-data.types";
import {
	Cash,
	Percentage,
	PositiveInt,
	Price,
} from "@trading-model/primitives/primitives";
import type { ActionSetId } from "./agent/action-mapper";
import {
	barsSinceInput,
	type HorizonGenome,
	playEpisode,
	playEpisodeSliced,
} from "./agent/decision-events";
import {
	type PolicyNetwork,
	TradingAgent,
	type TradingAgentConfig,
} from "./agent/trading-agent";
import {
	DEFAULT_MAX_EXPOSURE_FRACTION,
	type WalletConfigParams,
} from "./env/wallet-config";
import { EpisodeScores } from "./episode-scores";
import {
	type CandleStep,
	candleSteps,
	contiguousCandles,
	isConsistentCandle,
	savedCandleNorms,
} from "./features/feature-builder";
import { addMarketGroups, type MarketRecords } from "./features/market-groups";
import {
	type SignalSeries,
	withSignalInputs,
} from "./features/signal-features";
import {
	encoderInference,
	encoderLayout,
	zeroLayers,
} from "./neural-network/encoder-layout";
import { FeedForwardEngine } from "./neural-network/feed-forward-engine";
import { setWeights } from "./neural-network/network-serialization";
import {
	ActivationType,
	ConnectionType,
	InitialisationType,
	mergeConfig,
	type NormalisationType,
} from "./neural-network/type";
import {
	barsPerYear,
	type SegmentRatios,
	segmentRatios,
} from "./replay-metrics";
import { drain, type Sliced } from "./sliced";

/** The `genome.analyst` genes the signal depends on; `output` absent: `distribution`. */
export interface AnalystOutput {
	output?: "distribution" | "vector";
	horizon: number;
}

/** The genes of a manifest genome (ADR-0022) that decide how the model plays. */
export interface PolicyGenome {
	/** Analyst models only: how its outputs are read. */
	analyst?: AnalystOutput;
	network: {
		inputDim: number;
		outputDim: number;
		hiddenLayers: readonly {
			neurons: number;
			activation: ActivationType;
			connectionType?: ConnectionType;
			biasType?: InitialisationType;
		}[];
		/** Shared encoders by input group (ADR-0076 step 2): the weights are encoders, then the head. */
		encoders?: Readonly<
			Record<
				string,
				{
					vectorSize: number;
					hiddenLayers: readonly {
						neurons: number;
						activation: ActivationType;
					}[];
				}
			>
		>;
		normalization: NormalisationType;
		actionSet?: ActionSetId;
		inputMask?: readonly boolean[];
	};
	rl: { horizon: HorizonGenome };
}

/** Simulator of the manifest `replay` block (ADR-0066, ADR-0079). */
export interface SimulatorParams {
	initialCash: number;
	feeRate: number;
	executionCostRate: number;
	tradeFraction: number;
	observePosition: boolean;
	/** Cap the model was trained with (manifest `riskLimits`); default when absent. */
	maxExposureFraction?: number;
}

/** Network shape of a genome; the trainer adds its training settings. */
export function policyNetworkConfig(network: PolicyGenome["network"]) {
	return {
		neuronsByLayer: [
			network.inputDim,
			...network.hiddenLayers.map((layer) => layer.neurons),
			network.outputDim,
		].map((size) => PositiveInt.of(size)),
		// Q-values are unbounded, so the output layer stays linear.
		activationType: [
			...network.hiddenLayers.map((layer) => layer.activation),
			ActivationType.Linear,
		],
		connectionType:
			network.hiddenLayers[0]?.connectionType ?? ConnectionType.FullyConnected,
		biasInitialisationType:
			network.hiddenLayers[0]?.biasType ?? InitialisationType.Random,
		normalisationType: network.normalization,
	};
}

/** Wallet of a manifest simulator, with the default exposure cap when absent. */
export function simulatorWallet(
	simulator: SimulatorParams
): WalletConfigParams {
	return {
		initialCash: Cash.of(simulator.initialCash),
		initialPrice: Price.of(1),
		feeRate: Percentage.of(simulator.feeRate),
		executionCostRate: Percentage.of(simulator.executionCostRate),
		maxExposureFraction:
			simulator.maxExposureFraction ?? DEFAULT_MAX_EXPOSURE_FRACTION,
	};
}

/** The bars of a window, cleaned as the trainer does: consistent OHLC, last gap-free run. */
export const cleanCandles = (candles: CandleData[]): CandleData[] =>
	contiguousCandles(candles.filter(isConsistentCandle));

/**
 * Steps of a cleaned window from `from`, with the inputs in the trainer's
 * order: candle features (continuing `normalization`, else from the first
 * candle), signal inputs (ADR-0081), then the market groups when `records`
 * are given (ADR-0099).
 */
export function replaySteps(
	cleaned: CandleData[],
	from: number,
	inputs: {
		signals?: SignalSeries;
		records?: MarketRecords;
		normalization?: Record<string, unknown>;
	}
): CandleStep[] {
	const steps = withSignalInputs(
		candleSteps(
			cleaned,
			inputs.records ? undefined : from,
			savedCandleNorms(inputs.normalization)
		),
		cleaned,
		inputs.signals
	);
	if (!inputs.records) {
		return steps;
	}
	// The groups read the steps of the whole window (step i is candle i + 1): cut after.
	addMarketGroups(steps, cleaned, inputs.records);
	return steps.filter((step) => step.timestamp >= from);
}

/** How a genome trades on a simulator. */
export function policyAgentConfig(
	network: PolicyGenome["network"],
	simulator: SimulatorParams
): TradingAgentConfig {
	return {
		actionSet: network.actionSet,
		wallet: simulatorWallet(simulator),
		tradeFraction: simulator.tradeFraction,
		inputMask: network.inputMask,
		observePosition: simulator.observePosition,
	};
}

/** Inference network on the published weights (an encoder network when the genome has encoder genes); throws when they do not fit. */
export function inferenceEngine(
	genome: PolicyGenome,
	weights: Float32Array
): PolicyNetwork {
	const layout = encoderLayout(genome);
	if (layout) {
		return encoderInference(layout, weights);
	}
	const config = mergeConfig(policyNetworkConfig(genome.network));
	const layers = zeroLayers(config.neuronsByLayer);
	setWeights(layers, weights);
	return new FeedForwardEngine(config, layers);
}

/** Networks of `decideOnLastBar`: built once per loaded weights (a new model version is a new array), dropped with them. */
const engines = new WeakMap<
	Float32Array,
	{ genome: PolicyGenome; engine: PolicyNetwork }
>();

function cachedEngine(genome: PolicyGenome, weights: Float32Array) {
	const hit = engines.get(weights);
	if (hit?.genome === genome) {
		return hit.engine;
	}
	const engine = inferenceEngine(genome, weights);
	engines.set(weights, { genome, engine });
	return engine;
}

/** A greedy agent on the published weights; throws when they do not fit the network. */
function greedyAgent(
	genome: PolicyGenome,
	weights: Float32Array,
	simulator: SimulatorParams,
	engine = inferenceEngine(genome, weights)
): TradingAgent {
	return new TradingAgent(
		{
			...policyAgentConfig(genome.network, simulator),
			stateManagerCfg: { epsilonStart: 0, epsilonMin: 0 },
		},
		engine
	);
}

/** The `playEpisode` view of an agent. */
const player = (agent: TradingAgent) => ({
	step: (step: CandleStep, barsSince?: number) =>
		agent.step(
			step.features.toFloat32Array(),
			step.price,
			step.fillPrice,
			barsSinceInput(barsSince)
		),
	pnl: (mark?: CandleStep) => {
		if (mark) {
			agent.wallet.setPrice(mark.price);
		}
		return Number(agent.wallet.getPnL());
	},
});

/**
 * Replays a published model greedily (epsilon 0, ADR-0079 §3) on the candles
 * of its window, cleaned as the trainer does (consistent OHLC, last gap-free
 * run): features are normalised from its first candle, the episode
 * runs over the test steps (`testFrom` onwards), and the ratios are those of
 * the ADR-0069 admission, plus the fees and execution cost paid over the
 * replay. Throws when the weights do not fit the network.
 */
export function replayModel(
	input: Parameters<typeof replayModelSliced>[0]
): ReplayRatios {
	return drain(replayModelSliced(input));
}

type ReplayRatios = SegmentRatios & {
	feesPaid: number;
	executionCostPaid: number;
};

/** {@link replayModel} paused every {@link SLICE_BARS} bars, to run it with `yielding`. */
export function* replayModelSliced(input: {
	genome: PolicyGenome;
	weights: Float32Array;
	testFrom: number;
	simulator: SimulatorParams;
	candles: CandleData[];
	/** Set for a model that reads the market groups (ADR-0099), with the records of the window. */
	records?: MarketRecords;
	/** Set for a model with signal inputs (ADR-0081 §5). */
	signals?: SignalSeries;
}): Sliced<ReplayRatios> {
	const { genome } = input;
	const test = replaySteps(cleanCandles(input.candles), input.testFrom, input);
	// shortcut: the prelude above (~0.3 s at full CPU on 145k bars) runs unsliced, slice candleSteps if it nears the liveness.
	yield;
	const agent = greedyAgent(genome, input.weights, input.simulator);
	const curve: number[] = [];
	yield* playEpisodeSliced(
		test,
		genome.rl.horizon,
		player(agent),
		curve,
		genome.network.inputMask
	);
	return {
		...segmentRatios(new EpisodeScores(curve), barsPerYear(test) ?? 1, test),
		...agent.wallet.getCostsPaid(),
	};
}

/** Contiguous candles a decision needs at least; also the floor of `DECISION_WINDOW_BARS`. */
export const MIN_DECISION_BARS = 50;

/** The position a model targets on the last closed bar of a window (ADR-0087 §3). */
export interface LastBarDecision {
	/** Open time of the bar decided on: the caller checks it is the bar it expects. */
	barTimestamp: number;
	price: number;
	/** Simulated position (coin) after the last bar: what the model holds, whether or not it traded on this bar. */
	position: number;
	/** Whether the genome decides on this bar (`frameSkip`, or a detector in `on_event`). */
	decisionBar: boolean;
}

/**
 * Plays the model greedily over `candles` (cleaned as in the replay) on a
 * simulated wallet and returns the position it holds after the last bar, so
 * `share` and the exposure cap of the genome apply. Features continue the
 * training statistics of `normalization` (issue #5097). The
 * wallet starts at the window's first bar, so the same window gives the same
 * answer. Undefined when fewer than {@link MIN_DECISION_BARS} candles follow the
 * last gap: the wallet would restart flat on a truncated window.
 */
export function decideOnLastBar(input: {
	genome: PolicyGenome;
	weights: Float32Array;
	simulator: SimulatorParams;
	candles: CandleData[];
	/** Set for a model that reads the market groups (ADR-0099), with the records of the window. */
	records?: MarketRecords;
	/** Set for a model with signal inputs (ADR-0081 §5): read up to the close of the last bar. */
	signals?: SignalSeries;
	/** Manifest `normalization`: its `candle` statistics are continued over the window. */
	normalization?: Record<string, unknown>;
}): LastBarDecision | undefined {
	const window = cleanCandles(input.candles);
	if (window.length < MIN_DECISION_BARS) {
		return undefined;
	}
	const steps = replaySteps(window, Number.NEGATIVE_INFINITY, input);
	const last = steps[steps.length - 1];
	const agent = greedyAgent(
		input.genome,
		input.weights,
		input.simulator,
		cachedEngine(input.genome, input.weights)
	);
	const { bars } = playEpisode(
		steps,
		input.genome.rl.horizon,
		player(agent),
		[],
		input.genome.network.inputMask
	);
	return {
		barTimestamp: last.timestamp,
		price: Number(last.price),
		position: Number(agent.wallet.getPosition()),
		decisionBar: bars[bars.length - 1] === steps.length - 1,
	};
}
