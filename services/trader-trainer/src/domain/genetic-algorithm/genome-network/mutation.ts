import {
	ACTION_SET_IDS,
	ACTION_SETS,
} from "@trading-model/model-runtime/agent/action-mapper";
import { mutateInputMask } from "@trading-model/model-runtime/agent/input-mask";
import { sampleGaussian } from "@trading-model/model-runtime/noise";
import type { PositiveInt } from "@trading-model/primitives/primitives";
import type { LamarckGenome } from "../genome-fitness";
import type { MutationGenome } from "../genome-mutation";
import { clamp } from "../utils";
import { encodersOfMask } from "./encoders";
import type { EncoderGenome } from "./types";
import {
	ActivationType,
	ConnectionType,
	InitialisationType,
	type LayerGenome,
	type NetworkGenome,
	NormalisationType,
} from "./types";

const NORM_TYPES: NormalisationType[] = [
	NormalisationType.None,
	NormalisationType.LogarithmicNormalization,
	NormalisationType.DecimalScaling,
	NormalisationType.MinMax,
	NormalisationType.RobustScaling,
	NormalisationType.ZScore,
];

const ACTIVATIONS: ActivationType[] = [
	ActivationType.Relu,
	ActivationType.Sigmoid,
	ActivationType.Tanh,
	ActivationType.LeakyReLu,
	ActivationType.Elu,
	ActivationType.Mish,
	ActivationType.Gelu,
];

const CONNECTION_TYPES: ConnectionType[] = [
	ConnectionType.DenseSkip,
	ConnectionType.FullyConnected,
	ConnectionType.ResidualConnection,
];

const BIAS_TYPES: InitialisationType[] = [
	InitialisationType.Zeros,
	InitialisationType.Random,
	InitialisationType.Xavier,
	InitialisationType.He,
	InitialisationType.LeCun,
];

function pick<TValue>(arr: TValue[], rng: () => number): TValue {
	return arr[Math.floor(rng() * arr.length)];
}

function mutateLayer(
	layer: LayerGenome,
	mutation: MutationGenome,
	rng: () => number
): LayerGenome {
	const { rate, sigma } = mutation.rates;
	return {
		...layer,
		neurons: (rng() < rate
			? Math.max(1, layer.neurons + Math.round(sampleGaussian(rng, sigma * 10)))
			: layer.neurons) as PositiveInt,
		connectionType:
			rng() < rate * 0.3 ? pick(CONNECTION_TYPES, rng) : layer.connectionType,
		biasType: rng() < rate * 0.2 ? pick(BIAS_TYPES, rng) : layer.biasType,
	};
}

function _maybeResizeLayer(
	layers: LayerGenome[],
	rate: number,
	delta: 1 | -1,
	rng: () => number
): void {
	if (layers.length > 0 && rng() < rate) {
		const li = Math.floor(rng() * layers.length);
		layers[li] = {
			...layers[li],
			neurons: Math.max(1, layers[li].neurons + delta) as PositiveInt,
		};
	}
}

/** Maybe inserts a random layer, then maybe removes one. */
function _maybeAddOrRemoveLayer(
	layers: LayerGenome[],
	{ structural }: MutationGenome,
	rng: () => number
): void {
	if (rng() < structural.addLayerRate) {
		layers.splice(Math.floor(rng() * (layers.length + 1)), 0, {
			neurons: (16 + Math.floor(rng() * 32)) as PositiveInt,
			activation: pick(ACTIVATIONS, rng),
			connectionType: ConnectionType.DenseSkip,
			biasType: InitialisationType.Zeros,
		});
	}
	if (layers.length > 1 && rng() < structural.removeLayerRate) {
		layers.splice(Math.floor(rng() * layers.length), 1);
	}
}

/** Rare discrete genes (normalisation, action set) mutate at a fifth of the base rate. */
const DISCRETE_GENE_RATE_FACTOR = 0.2;

/** FEATURE_TOPOLOGY_GENES (ADR-0076 §4): fixed, written bounds of the depth and width genes. */
export const TOPOLOGY_BOUNDS = {
	maxLayers: 4,
	minNeurons: 8,
	maxNeurons: 128,
} as const;

function _boundTopology(layers: LayerGenome[]): LayerGenome[] {
	const { maxLayers, minNeurons, maxNeurons } = TOPOLOGY_BOUNDS;
	return layers.slice(0, maxLayers).map((layer) => ({
		...layer,
		neurons: clamp(layer.neurons, minNeurons, maxNeurons) as PositiveInt,
	}));
}

/** FEATURE_SHARED_ENCODERS: allowed encoder vector sizes (ADR-0076 §4). */
const ENCODER_SIZES = [16, 32, 64, 128];

/** Mutates one encoder; a missing one is created from `base`. The last layer always has `vectorSize` neurons. */
function _mutateEncoder(
	old: EncoderGenome | undefined,
	base: LayerGenome,
	mutationConfig: MutationGenome,
	discreteRate: number,
	rng: () => number
): EncoderGenome {
	const vectorSize =
		!old || rng() < discreteRate ? pick(ENCODER_SIZES, rng) : old.vectorSize;
	const layers = (old?.hiddenLayers ?? [base]).map((layer) =>
		rng() < mutationConfig.rates.rate
			? mutateLayer(layer, mutationConfig, rng)
			: { ...layer }
	);
	_maybeAddOrRemoveLayer(layers, mutationConfig, rng);
	const hiddenLayers = _boundTopology(layers);
	hiddenLayers[hiddenLayers.length - 1].neurons = vectorSize as PositiveInt;
	return { vectorSize, hiddenLayers };
}

export function mutateNetworkStructure(ctx: {
	genome: LamarckGenome;
	mutationConfig: MutationGenome;
	rng: () => number;
}): NetworkGenome {
	const { genome, mutationConfig, rng } = ctx;
	const layers = genome.network.hiddenLayers.map((layer) =>
		rng() < mutationConfig.rates.rate
			? mutateLayer(layer, mutationConfig, rng)
			: { ...layer }
	);
	const discreteRate = mutationConfig.rates.rate * DISCRETE_GENE_RATE_FACTOR;

	_maybeResizeLayer(layers, mutationConfig.structural.addNeuronRate, 1, rng);
	_maybeResizeLayer(
		layers,
		mutationConfig.structural.removeNeuronRate,
		-1,
		rng
	);
	_maybeAddOrRemoveLayer(layers, mutationConfig, rng);

	const actionSet =
		genome.gaControl.actionSetGene && rng() < discreteRate
			? pick(ACTION_SET_IDS, rng)
			: genome.network.actionSet;

	const inputMask = genome.network.inputMask
		? mutateInputMask(genome.network.inputMask, rng)
		: undefined;

	return {
		...genome.network,
		...(actionSet && {
			actionSet,
			outputDim: ACTION_SETS[actionSet].length as PositiveInt,
		}),
		hiddenLayers: genome.gaControl.topologyGene
			? _boundTopology(layers)
			: layers,
		normalization:
			rng() < discreteRate
				? pick(NORM_TYPES, rng)
				: genome.network.normalization,
		...(inputMask && { inputMask }),
		...(genome.gaControl.encoderGene && {
			encoders: encodersOfMask(inputMask, (group) =>
				_mutateEncoder(
					genome.network.encoders?.[group],
					genome.network.hiddenLayers[0],
					mutationConfig,
					discreteRate,
					rng
				)
			),
		}),
	};
}
