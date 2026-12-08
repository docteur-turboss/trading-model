import { agentError } from "../errors";
import type { LayerMemory } from "./type";

/** Trainable parameters (weights + biases) of all layers. */
export function parameterCount(layers: LayerMemory[]): number {
	return layers.reduce(
		(total, layer) => total + layer.weights.length + layer.bias.length,
		0
	);
}

/** Every parameter in one buffer: per layer its weights (row per neuron), then its biases. */
export function getWeights(layers: LayerMemory[]): Float32Array {
	const buffer = new Float32Array(parameterCount(layers));
	let cursor = 0;
	for (const layer of layers) {
		for (const part of [layer.weights, layer.bias]) {
			buffer.set(part, cursor);
			cursor += part.length;
		}
	}
	return buffer;
}

/** Loads a `getWeights` buffer; throws when its length is not the parameter count. */
export function setWeights(layers: LayerMemory[], buffer: Float32Array): void {
	const expected = parameterCount(layers);
	if (buffer.length !== expected) {
		throw agentError(
			`Buffer length mismatch: expected ${expected}, got ${buffer.length}`
		);
	}
	let cursor = 0;
	for (const layer of layers) {
		for (const part of [layer.weights, layer.bias]) {
			part.set(buffer.subarray(cursor, cursor + part.length));
			cursor += part.length;
		}
	}
}
