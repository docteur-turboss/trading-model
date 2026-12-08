import { agentError } from "../errors";
import { ACTIVATIONS } from "./activation";
import { NORMALIZERS } from "./normalizers";
import {
	ConnectionType,
	type ForwardContext,
	type LayerMemory,
	type NeuralNetworkConfig,
	NormalisationType,
} from "./type";

export class FeedForwardEngine {
	constructor(
		private readonly _config: Required<NeuralNetworkConfig>,
		private readonly _layers: LayerMemory[]
	) {}

	/** `reuse`: a context of this engine the caller no longer reads; its layer arrays are overwritten. */
	forward(input: Float32Array, reuse?: ForwardContext): ForwardContext {
		const expected = this._config.neuronsByLayer[0];

		if (input.length !== expected) {
			throw agentError(`Expected input size ${expected}, got ${input.length}`);
		}

		const normalized = this._normalize(input);
		const layerZValues: Float32Array[] = [];
		const layerOutputs: Float32Array[] = [];
		let current = normalized;
		for (let layerIndex = 0; layerIndex < this._layers.length; layerIndex++) {
			const zValues = this._preActivations(
				this._layers[layerIndex],
				current,
				reuse?.layerZValues[layerIndex]
			);
			const skip =
				this._config.connectionType === ConnectionType.ResidualConnection
					? current
					: normalized;
			current = this._activate(
				zValues,
				layerIndex,
				skip,
				reuse?.layerOutputs[layerIndex]
			);
			layerZValues.push(zValues);
			layerOutputs.push(current);
		}
		return { input: normalized, output: current, layerZValues, layerOutputs };
	}

	private _preActivations(
		layer: LayerMemory,
		input: Float32Array,
		reuse?: Float32Array
	): Float32Array {
		const { fanIn, fanOut, weights, bias } = layer;
		const zValues = reuse ?? new Float32Array(fanOut);
		for (let j = 0; j < fanOut; j++) {
			let sum = this._config.useBias ? bias[j] : 0;
			const rowOffset = j * fanIn;
			for (let idx = 0; idx < fanIn; idx++) {
				sum += weights[rowOffset + idx] * input[idx];
			}
			zValues[j] = sum;
		}
		return zValues;
	}

	/** Activation of `zValues` into `reuse` or a new array, plus the skip term: DenseSkip adds `skip` where sizes match; ResidualConnection adds it to hidden layers, truncated or zero-padded (no parameters). */
	private _activate(
		zValues: Float32Array,
		layerIndex: number,
		skip: Float32Array,
		reuse?: Float32Array
	): Float32Array {
		const { fn } = ACTIVATIONS[this._config.activationType[layerIndex]];
		const output = reuse ?? new Float32Array(zValues.length);
		for (let i = 0; i < output.length; i++) {
			output[i] = fn(zValues[i]);
		}
		const { connectionType } = this._config;
		const skips =
			(connectionType === ConnectionType.DenseSkip &&
				skip.length === output.length) ||
			(connectionType === ConnectionType.ResidualConnection &&
				layerIndex < this._layers.length - 1);
		const added = skips ? Math.min(skip.length, output.length) : 0;
		for (let i = 0; i < added; i++) {
			output[i] += skip[i];
		}
		return output;
	}

	private _normalize(input: Float32Array): Float32Array {
		if (this._config.normalisationType === NormalisationType.None) {
			return input;
		}
		const data = new Float32Array(input);
		const len = data.length;
		return len === 0
			? data
			: NORMALIZERS[this._config.normalisationType].normalize({ data, len });
	}
}
