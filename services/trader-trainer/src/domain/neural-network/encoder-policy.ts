import { marketInputDim } from "@trading-model/model-runtime/agent/decision-events";
import { inputGroupIndices } from "@trading-model/model-runtime/agent/input-mask";
import { FEATURE_DIM } from "@trading-model/model-runtime/feature-vector-codec";
import {
	type EncoderContext,
	EncoderNetwork,
	type GroupEncoder,
} from "@trading-model/model-runtime/neural-network/encoder-network";
import {
	getWeights,
	parameterCount,
	setWeights,
} from "@trading-model/model-runtime/neural-network/network-serialization";
import {
	ActivationType,
	type LayerMemory,
	type NeuralNetworkConfig,
	NormalisationType,
} from "@trading-model/model-runtime/neural-network/type";
import { PositiveInt } from "@trading-model/primitives/primitives";
import type { LamarckGenome } from "../genetic-algorithm/genome";
import type { DeepReadonly } from "../genetic-algorithm/shared-types";
import { NeuralNetworkBuilder } from "./neural-network-builder";

/** Configs of the parts of an encoder network (FEATURE_SHARED_ENCODERS, ADR-0076 step 2). */
export interface EncoderLayout {
	/** Market inputs: the inputs from there on (agent state) go to the head. */
	marketSize: number;
	encoders: { group: number; inputs: number[]; config: NeuralNetworkConfig }[];
	head: NeuralNetworkConfig;
}

/** The layout of a genome with encoder genes; `undefined` without: one MLP. `base`: the training settings of every part. */
export function encoderLayout(
	genome: DeepReadonly<LamarckGenome>,
	base: Partial<NeuralNetworkConfig> = {}
): EncoderLayout | undefined {
	const { network } = genome;
	if (!network.encoders) {
		return undefined;
	}
	const marketSize =
		network.inputDim - marketInputDim(genome.rl.horizon) + FEATURE_DIM;
	const groups = network.inputMask
		? inputGroupIndices(marketSize, network.inputMask.length)
		: [Array.from({ length: marketSize }, (_, at) => at)];
	// No normalisation: the head's input gradient would skip it.
	const part = (
		inputSize: number,
		hidden: readonly { neurons: number; activation: ActivationType }[],
		outputSize: number
	): NeuralNetworkConfig => ({
		...base,
		neuronsByLayer: [
			inputSize,
			...hidden.map((layer) => layer.neurons),
			outputSize,
		].map((size) => PositiveInt.of(size)),
		activationType: [
			...hidden.map((layer) => layer.activation),
			ActivationType.Linear,
		],
		normalisationType: NormalisationType.None,
	});
	const encoders = Object.entries(network.encoders)
		.sort(([left], [right]) => Number(left) - Number(right))
		.flatMap(([group, gene]) => {
			const inputs = groups[Number(group)] ?? [];
			return inputs.length
				? [
						{
							group: Number(group),
							inputs,
							config: part(inputs.length, gene.hiddenLayers, gene.vectorSize),
						},
					]
				: [];
		});
	const tokenSize = encoders.reduce(
		(sum, { config }) =>
			sum + (config.neuronsByLayer?.[config.neuronsByLayer.length - 1] ?? 0),
		0
	);
	return {
		marketSize,
		encoders,
		head: part(
			tokenSize + network.inputDim - marketSize,
			network.hiddenLayers,
			network.outputDim
		),
	};
}

/** Weights of each encoder by input group (the flat layout of `EncoderPolicy`: encoders in group order, then the head). */
export function encoderWeights(
	layout: EncoderLayout,
	weights: Float32Array
): Map<number, Float32Array> {
	const slices = new Map<number, Float32Array>();
	let at = 0;
	for (const { group, config } of layout.encoders) {
		const size = parameterCount(NeuralNetworkBuilder.build(config).layers);
		slices.set(group, weights.slice(at, at + size));
		at += size;
	}
	return slices;
}

/** The Q-network of a trainer agent made of encoders and a head; weights flat: encoders, then head. */
export class EncoderPolicy {
	private readonly _network: EncoderNetwork;
	private readonly _layers: LayerMemory[];

	constructor(layout: EncoderLayout) {
		const encoders = layout.encoders.map(
			({ inputs, config }): GroupEncoder => ({
				inputs,
				...NeuralNetworkBuilder.build(config),
			})
		);
		const head = NeuralNetworkBuilder.build(layout.head);
		this._network = new EncoderNetwork(layout.marketSize, encoders, head);
		this._layers = [...encoders, head].flatMap((part) => part.layers);
	}

	forward(input: Float32Array): EncoderContext {
		return this._network.forward(input);
	}

	trainFrom(context: { output: Float32Array }, targets: Float32Array): void {
		this._network.trainFrom(context as EncoderContext, targets);
	}

	getWeights(): Float32Array {
		return getWeights(this._layers);
	}

	setWeights(buffer: Float32Array): void {
		setWeights(this._layers, buffer);
	}

	parameterCount(): number {
		return parameterCount(this._layers);
	}
}
