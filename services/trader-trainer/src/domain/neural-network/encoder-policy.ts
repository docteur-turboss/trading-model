import type { EncoderLayout } from "@trading-model/model-runtime/neural-network/encoder-layout";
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
import type { LayerMemory } from "@trading-model/model-runtime/neural-network/type";
import { NeuralNetworkBuilder } from "./neural-network-builder";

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

	forward(
		input: Float32Array,
		slot?: 0 | 1 | { output: Float32Array }
	): EncoderContext {
		// A numeric slot has no scratch here: only a previous result is reused.
		return this._network.forward(
			input,
			typeof slot === "object" ? (slot as EncoderContext) : undefined
		);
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
