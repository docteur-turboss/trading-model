import { agentError } from "@trading-model/model-runtime/errors";
import type { NnTrainingDeps } from "@trading-model/model-runtime/neural-network/backprop-engine";
import {
	type LayerMemory,
	mergeConfig,
	type NeuralNetworkConfig,
} from "@trading-model/model-runtime/neural-network/type";
import { PositiveInt } from "@trading-model/primitives/primitives";
import type { LayerDims } from "./initializers";
import { INITIALIZERS } from "./initializers";

function _initArray(
	length: number,
	type: Required<NeuralNetworkConfig>["initialisationType"],
	dims: LayerDims,
	rng: Required<NeuralNetworkConfig>["rng"]
): Float32Array {
	const values = new Float32Array(length);
	for (let i = 0; i < length; i++) {
		values[i] = INITIALIZERS[type].initialize(dims, rng);
	}
	return values;
}

function _createLayerMemories(
	config: Required<NeuralNetworkConfig>
): LayerMemory[] {
	const sizes = config.neuronsByLayer;
	return sizes.slice(1).map((fanOut, idx) => {
		const dims = { fanIn: sizes[idx], fanOut };
		if (dims.fanIn <= 0 || fanOut <= 0) {
			throw agentError("Layer sizes must be positive integers");
		}
		const { rng } = config;
		// Weights before bias: the PRNG draw order.
		return {
			fanIn: PositiveInt.of(dims.fanIn),
			fanOut: PositiveInt.of(fanOut),
			weights: _initArray(
				dims.fanIn * fanOut,
				config.initialisationType,
				dims,
				rng
			),
			bias: _initArray(fanOut, config.biasInitialisationType, dims, rng),
			gradW: new Float32Array(dims.fanIn * fanOut),
			gradB: new Float32Array(fanOut),
		};
	});
}

export const NeuralNetworkBuilder = {
	build(cfg: NeuralNetworkConfig): NnTrainingDeps {
		const config = mergeConfig(cfg);
		if (config.neuronsByLayer.length < 2) {
			throw agentError(
				"Neural network must have at least 2 layers (input + output)"
			);
		}
		const layers = _createLayerMemories(config);
		if (config.activationType.length !== layers.length) {
			throw agentError(
				`ActivationType must be the same length of the layers. Expected : ${layers.length}, got ${config.activationType.length}`
			);
		}
		return { config, layers };
	},
};
