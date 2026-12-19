import { agentError } from "@trading-model/model-runtime/errors";
import { BackpropEngine } from "@trading-model/model-runtime/neural-network/backprop-engine";
import { FeedForwardEngine } from "@trading-model/model-runtime/neural-network/feed-forward-engine";
import {
	getWeights as getWeightsFn,
	parameterCount as parameterCountFn,
	setWeights as setWeightsFn,
} from "@trading-model/model-runtime/neural-network/network-serialization";
import type {
	ForwardContext,
	LayerMemory,
	NeuralNetworkConfig,
} from "@trading-model/model-runtime/neural-network/type";
import { NeuralNetworkBuilder } from "./neural-network-builder";

function _validateSize(kind: string, actual: number, expected: number): void {
	if (actual !== expected) {
		throw agentError(`Expected ${kind} size ${expected}, got ${actual}`);
	}
}

/** What the agent and the replay need of a Q-network: one MLP or encoders and a head. */
export interface QNetwork {
	forward(
		input: Float32Array,
		slot?: 0 | 1 | { output: Float32Array }
	): { output: Float32Array };
	trainFrom(context: { output: Float32Array }, targets: Float32Array): void;
	getWeights(): Float32Array;
	setWeights(buffer: Float32Array): void;
	parameterCount(): number;
}

export class NeuralNetwork {
	private readonly _layers: LayerMemory[];
	private readonly _feedForward: FeedForwardEngine;
	private readonly _backprop: BackpropEngine;
	private readonly _config: Required<NeuralNetworkConfig>;
	private readonly _scratch: ForwardContext[] = [];

	constructor(cfg: NeuralNetworkConfig) {
		const { config, layers } = NeuralNetworkBuilder.build(cfg);
		this._config = config;
		this._layers = layers;
		this._feedForward = new FeedForwardEngine(config, layers);
		this._backprop = new BackpropEngine({ config, layers });
	}

	/** With `slot`, the result lives in that slot's buffers until its next use: never keep it. An object slot is a previous result of this network, its buffers to overwrite. */
	public forward(
		input: Float32Array,
		slot?: 0 | 1 | { output: Float32Array }
	): ForwardContext {
		if (slot === undefined) {
			return this._feedForward.forward(input);
		}
		if (typeof slot === "object") {
			return this._feedForward.forward(input, slot as ForwardContext);
		}
		this._scratch[slot] = this._feedForward.forward(input, this._scratch[slot]);
		return this._scratch[slot];
	}

	/** `trainFrom` on a forward pass already made with the current weights. */
	public trainFrom(context: ForwardContext, targets: Float32Array): void {
		const sizes = this._config.neuronsByLayer;
		_validateSize("target", targets.length, sizes[sizes.length - 1]);
		this._backprop.backprop(context, targets);
	}

	public getWeights(): Float32Array {
		return getWeightsFn(this._layers);
	}

	public setWeights(buffer: Float32Array): void {
		setWeightsFn(this._layers, buffer);
	}

	public parameterCount(): number {
		return parameterCountFn(this._layers);
	}
}
