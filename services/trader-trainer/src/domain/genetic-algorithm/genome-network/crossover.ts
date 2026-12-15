import { DEFAULT_ACTION_SET } from "@trading-model/model-runtime/agent/action-mapper";
import { crossoverInputMask } from "@trading-model/model-runtime/agent/input-mask";
import type { PositiveInt } from "@trading-model/primitives/primitives";
import type { LayerGenome, NetworkGenome } from "./types";

export function crossoverNetwork(ctx: {
	left: NetworkGenome;
	right: NetworkGenome;
	rng: () => number;
}): NetworkGenome {
	const { left, right, rng } = ctx;
	const either = <TGene>(geneA: TGene, geneB: TGene): TGene =>
		rng() < 0.5 ? geneA : geneB;

	// The child takes the action set and output layer size of one parent.
	const outputParent =
		(left.actionSet ?? DEFAULT_ACTION_SET) ===
			(right.actionSet ?? DEFAULT_ACTION_SET) || rng() < 0.5
			? left
			: right;

	const [shorter, longer] =
		left.hiddenLayers.length >= right.hiddenLayers.length
			? [right.hiddenLayers, left.hiddenLayers]
			: [left.hiddenLayers, right.hiddenLayers];

	const { actionSet: _leftSet, ...leftBase } = left;
	return {
		...leftBase,
		outputDim: outputParent.outputDim,
		...(outputParent.actionSet && { actionSet: outputParent.actionSet }),
		hiddenLayers: longer.flatMap((excess, idx): LayerGenome[] => {
			if (idx >= shorter.length) {
				return rng() < 0.5 ? [{ ...excess }] : [];
			}
			const layerA = left.hiddenLayers[idx];
			const layerB = right.hiddenLayers[idx];
			return [
				{
					neurons: Math.round(
						either(layerA.neurons, layerB.neurons)
					) as PositiveInt,
					activation: either(layerA.activation, layerB.activation),
					connectionType: either(layerA.connectionType, layerB.connectionType),
					biasType: either(layerA.biasType, layerB.biasType),
				},
			];
		}),
		normalization: either(left.normalization, right.normalization),
		...(left.inputMask &&
			right.inputMask && {
				inputMask: crossoverInputMask(left.inputMask, right.inputMask, rng),
			}),
		...((left.encoders || right.encoders) && {
			encoders: Object.fromEntries(
				[
					...new Set([
						...Object.keys(left.encoders ?? {}),
						...Object.keys(right.encoders ?? {}),
					]),
				].flatMap((group) => {
					const mine = left.encoders?.[group];
					const theirs = right.encoders?.[group];
					const gene = mine && theirs ? either(mine, theirs) : (mine ?? theirs);
					return gene ? [[group, { ...gene }]] : [];
				})
			),
		}),
	};
}
