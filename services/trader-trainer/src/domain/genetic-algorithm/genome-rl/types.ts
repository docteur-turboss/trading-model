import type {
	Percentage,
	PositiveInt,
	Probability,
} from "@trading-model/primitives/primitives";
import type { ClipBounds } from "../genome-network/types";

/** Upper bound of the replay minibatch: each stored transition trains on it. */
export const MaxBatchSize = 64;

/** Upper bound of the replay buffer: its PER trees are allocated up front. */
export const MaxBufferSize = 100_000;

interface RewardShapingGenome {
	clipBounds: ClipBounds;
	clip: boolean;
	scale: boolean;
	scaleFactor: Percentage;
	normalize: boolean;
	sparse: boolean;
}

/**
 * When to decide (ADR-0076 §5). Present only behind
 * FEATURE_EVENT_DRIVEN_DECISIONS; `mode` is set at creation and never
 * mutated, so a population shares one network width.
 */
export interface DecisionGenome {
	mode: "every_bar" | "on_event";
	/** |close move| over the event window (fraction) that fires the detector. */
	priceMove: number;
	/** Volume / its standard deviation (`volumeRatio`) that fires the detector. */
	volumeMultiple: number;
	/** Fewest bars between two decisions. */
	minGap: PositiveInt;
	/** FEATURE_ANCHORED_EVENT_DECISIONS: set at creation, never mutated. */
	anchorBars?: PositiveInt;
	/** FEATURE_EXTRA_EVENT_DETECTORS: |top-10 book imbalance| that fires the detector. */
	bookImbalance?: number;
	/** Largest trade over its 24 h mean that fires the detector. */
	tradeMultiple?: number;
	/** Bars of the fast and slow moving averages whose cross fires the detector. */
	maFast?: number;
	maSlow?: number;
	/** FEATURE_ALLOCATOR_EVENTS, allocator only: assets that decide on a bar (the `topK` strongest events). */
	topK?: PositiveInt;
}

/** How a population decides: every bar (false), on events, anchored and/or with the extra detectors. */
export type EventDrivenMode =
	| boolean
	| "anchored"
	| "extended"
	| "anchored+extended";

interface HorizonGenome {
	maxEpisodeLength: PositiveInt;
	nStepReturn: PositiveInt;
	frameSkip: PositiveInt;
	/** Decision timing; absent: every bar (every `frameSkip` bars). */
	decision?: DecisionGenome;
}

interface DiscretePolicyGenome {
	epsilonStart: Probability;
	epsilonMin: Probability;
	epsilonDecay: Probability;
}

interface ReplayBufferGenome {
	bufferSize: PositiveInt;
	prioritized: boolean;
	alphaPER: Probability;
	betaPER: Probability;
	betaAnneal: boolean;
	/** Transitions replayed after each stored one. */
	batchSize: PositiveInt;
}

export interface RLGenome {
	gamma: Probability;
	learningRate: Percentage;
	rewardShaping: RewardShapingGenome;
	horizon: HorizonGenome;
	discretePolicy: DiscretePolicyGenome;
	replayBuffer: ReplayBufferGenome;
}
