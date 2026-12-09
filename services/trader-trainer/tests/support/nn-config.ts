import {
	ActivationType,
	ConnectionType,
	InitialisationType,
	type NeuralNetworkConfig,
	NormalisationType,
} from "@trading-model/model-runtime/neural-network/type";
import type { PositiveInt } from "@trading-model/primitives/primitives";

export function makeNnConfig(
	overrides?: Partial<NeuralNetworkConfig>
): NeuralNetworkConfig {
	return {
		neuronsByLayer: [4, 6, 3] as PositiveInt[],
		activationType: [ActivationType.Relu, ActivationType.Sigmoid],
		initialisationType: InitialisationType.Zeros,
		normalisationType: NormalisationType.None,
		connectionType: ConnectionType.FullyConnected,
		...overrides,
	};
}
