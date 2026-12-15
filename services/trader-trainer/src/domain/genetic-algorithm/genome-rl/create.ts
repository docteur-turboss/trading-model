import { NumericRange } from "@trading-model/primitives/numeric-range";
import {
	Percentage,
	PositiveInt,
	Probability,
} from "@trading-model/primitives/primitives";
import { createDecisionGenome } from "./decision";
import type { EventDrivenMode, RLGenome } from "./types";

export function createRLGenome(eventDriven: EventDrivenMode = false): RLGenome {
	return {
		// 0.9: over 24 seeded markets, 0.99 learned in 14 of them, 0.9 in 19
		// (ADR-0025); the GA still evolves it within [0.8, 0.9999].
		gamma: Probability.of(0.9),
		learningRate: Percentage.of(1e-3),
		rewardShaping: {
			clip: false,
			clipBounds: new NumericRange(-1, 1),
			scale: false,
			scaleFactor: Percentage.of(1),
			normalize: false,
			sparse: false,
		},
		horizon: {
			maxEpisodeLength: PositiveInt.of(500),
			nStepReturn: PositiveInt.of(1),
			frameSkip: PositiveInt.of(1),
			...(eventDriven && {
				decision: createDecisionGenome(
					typeof eventDriven === "string" && eventDriven.startsWith("anchored"),
					typeof eventDriven === "string" && eventDriven.endsWith("extended")
				),
			}),
		},
		discretePolicy: {
			epsilonStart: Probability.of(1.0),
			epsilonMin: Probability.of(0.05),
			epsilonDecay: Probability.of(0.995),
		},
		replayBuffer: {
			bufferSize: PositiveInt.of(10_000),
			prioritized: false,
			alphaPER: Probability.of(0.6),
			betaPER: Probability.of(0.4),
			betaAnneal: true,
			batchSize: PositiveInt.of(8),
		},
	};
}
