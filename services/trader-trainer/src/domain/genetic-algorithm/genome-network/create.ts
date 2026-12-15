import { PositiveInt } from "@trading-model/primitives/primitives";
import { NETWORK_INPUT_LAYOUT } from "../../agent/agent-state";
import type { EventDrivenMode } from "../genome-rl/types";
import {
	ActivationType,
	ConnectionType,
	InitialisationType,
	type NetworkGenome,
	NormalisationType,
} from "./types";

/** `inputDim`: the size of the encoded steps plus the agent state, when the steps carry signal inputs. */
export function createNetworkGenome(
	eventDriven: EventDrivenMode = false,
	inputDim: number = NETWORK_INPUT_LAYOUT.dim,
	maskGroups = 0
): NetworkGenome {
	return {
		inputDim: PositiveInt.of(inputDim + (eventDriven ? 1 : 0)),
		outputDim: PositiveInt.of(3),
		hiddenLayers: [64, 32].map((neurons) => ({
			neurons: PositiveInt.of(neurons),
			activation: ActivationType.Relu,
			connectionType: ConnectionType.DenseSkip,
			biasType: InitialisationType.Zeros,
		})),
		normalization: NormalisationType.None,
		...(maskGroups > 0 && { inputMask: new Array(maskGroups).fill(true) }),
	};
}
