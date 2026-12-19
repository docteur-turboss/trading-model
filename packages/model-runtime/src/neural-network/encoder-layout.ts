import { PositiveInt } from "@trading-model/primitives/primitives";
import { marketInputDim } from "../agent/decision-events";
import { inputGroupIndices } from "../agent/input-mask";
import { FEATURE_DIM } from "../feature-vector-codec";
import type { ModelArtifactReader } from "../model-artifact-reader";
import { type ModelManifest, verifyModel } from "../model-manifest";
import type { PolicyGenome } from "../replay";
import {
	type EncoderContext,
	EncoderNetwork,
	type GroupEncoder,
} from "./encoder-network";
import { parameterCount, setWeights } from "./network-serialization";
import {
	ActivationType,
	type LayerMemory,
	mergeConfig,
	type NeuralNetworkConfig,
	NormalisationType,
} from "./type";

/** Configs of the parts of an encoder network (FEATURE_SHARED_ENCODERS, ADR-0076 step 2). */
export interface EncoderLayout {
	/** Market inputs: the inputs from there on (agent state) go to the head. */
	marketSize: number;
	encoders: { group: number; inputs: number[]; config: NeuralNetworkConfig }[];
	head: NeuralNetworkConfig;
}

/** Layers of a config with zero weights, to be filled by `setWeights`; no gradients (inference only). */
export function zeroLayers(sizes: readonly PositiveInt[]): LayerMemory[] {
	return sizes.slice(1).map((fanOut, idx) => ({
		fanIn: sizes[idx],
		fanOut,
		weights: new Float32Array(sizes[idx] * fanOut),
		bias: new Float32Array(fanOut),
		gradW: new Float32Array(0),
		gradB: new Float32Array(0),
	}));
}

/** The layout of a genome with encoder genes; `undefined` without: one MLP. `base`: the training settings of every part. */
export function encoderLayout(
	genome: PolicyGenome,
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

const sizeOf = ({ config }: { config: NeuralNetworkConfig }) =>
	parameterCount(zeroLayers(config.neuronsByLayer ?? []));

/** Weights of each encoder by input group (the flat layout of `EncoderPolicy`: encoders in group order, then the head). */
export function encoderWeights(
	layout: EncoderLayout,
	weights: Float32Array
): Map<number, Float32Array> {
	const slices = new Map<number, Float32Array>();
	let at = 0;
	for (const encoder of layout.encoders) {
		const size = sizeOf(encoder);
		slices.set(encoder.group, weights.slice(at, at + size));
		at += size;
	}
	return slices;
}

/** Inference network of a layout on its flat weights; throws when they do not fit. */
export function encoderInference(
	layout: EncoderLayout,
	weights: Float32Array
): { forward(input: Float32Array): EncoderContext } {
	const build = (config: NeuralNetworkConfig) => {
		const merged = mergeConfig(config);
		return { config: merged, layers: zeroLayers(merged.neuronsByLayer) };
	};
	const encoders = layout.encoders.map(
		({ inputs, config }): GroupEncoder => ({ inputs, ...build(config) })
	);
	const head = build(layout.head);
	setWeights(
		[...encoders, head].flatMap((part) => part.layers),
		weights
	);
	return new EncoderNetwork(layout.marketSize, encoders, head);
}

/**
 * The weights of an asset model with each encoder replaced by the published
 * component it names (`role: "encoder"`, ADR-0076 §7), every one checked
 * against its manifest and sha256. No encoder component: the weights as they are.
 */
export async function withEncoderComponents(
	trainer: Pick<ModelArtifactReader<ModelManifest>, "manifest" | "weights">,
	manifest: ModelManifest,
	weights: Float32Array
): Promise<Float32Array> {
	const refs = (manifest.components ?? []).filter(
		({ role }) => role === "encoder"
	);
	if (refs.length === 0) {
		return weights;
	}
	const layout = encoderLayout(manifest.genome);
	if (refs.length !== layout?.encoders.length) {
		throw new Error(
			`Model ${manifest.symbol}/${manifest.version} names ${refs.length} encoders for ${layout?.encoders.length ?? 0} in its genome`
		);
	}
	const merged = weights.slice();
	let at = 0;
	for (const [index, ref] of refs.entries()) {
		const symbol = ref.symbol ?? ref.id;
		if (!symbol) {
			throw new Error(
				`Encoder component ${index} of ${manifest.symbol} has no id`
			);
		}
		const [encoder, part] = await Promise.all([
			trainer.manifest(symbol, ref.version),
			trainer.weights(symbol, ref.version),
		]);
		verifyModel({
			model: { symbol, version: ref.version, sha256: ref.sha256 },
			manifest: encoder,
			weights: part.bytes,
		});
		const slice = new Float32Array(new Uint8Array(part.bytes).buffer);
		if (slice.length !== sizeOf(layout.encoders[index])) {
			throw new Error(`Encoder ${symbol}/${ref.version} does not fit its slot`);
		}
		merged.set(slice, at);
		at += slice.length;
	}
	return merged;
}
