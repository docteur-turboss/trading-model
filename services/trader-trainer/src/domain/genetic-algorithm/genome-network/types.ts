import type { ActionSetId } from "@trading-model/model-runtime/agent/action-mapper";
import {
	ActivationType,
	ConnectionType,
	InitialisationType,
	NormalisationType,
} from "@trading-model/model-runtime/neural-network/type";
import type { NumericRange } from "@trading-model/primitives/numeric-range";
import type { PositiveInt } from "@trading-model/primitives/primitives";

export {
	ActivationType,
	ConnectionType,
	InitialisationType,
	NormalisationType,
};

export type ClipBounds = NumericRange;

export interface LayerGenome {
	neurons: PositiveInt;
	activation: ActivationType;
	connectionType: ConnectionType;
	biasType: InitialisationType;
}

/** Encoder of one input group: output vector size and hidden layers (ADR-0076 step 2). */
export interface EncoderGenome {
	vectorSize: number;
	hiddenLayers: LayerGenome[];
}

export interface NetworkGenome {
	inputDim: PositiveInt;
	/** One output per action of `actionSet`. */
	outputDim: PositiveInt;
	/** Action space (ADR-0076); absent: `sell_hold_buy`. */
	actionSet?: ActionSetId;
	hiddenLayers: LayerGenome[];
	normalization: NormalisationType;
	/** FEATURE_INPUT_MASK_GENE (ADR-0082): per input group, false zeroes it. Absent: all active. */
	inputMask?: boolean[];
	/** FEATURE_SHARED_ENCODERS: encoder per input group index; a group off in `inputMask` has none, so no parameter. */
	encoders?: Record<string, EncoderGenome>;
}
