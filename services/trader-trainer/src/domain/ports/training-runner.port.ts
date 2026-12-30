import type { AllocationTrace } from "../genetic-algorithm/allocator";
import type { GaTelemetry } from "../genetic-algorithm/ga-telemetry";
import type { WindowSet } from "../genetic-algorithm/generation-types";
import type {
	GenomeFitnessMeta,
	LamarckGenome,
} from "../genetic-algorithm/genome";
import type { DeepReadonly } from "../genetic-algorithm/shared-types";
import type { TrainingSettings } from "../training-settings";

export interface TrainingSessionResult {
	bestGenome: DeepReadonly<LamarckGenome>;
	bestFitness: number;
	bestFitnessMeta?: GenomeFitnessMeta;
	generation: number;
	/** Allocator session: shares of the best allocator on the validation segment. */
	allocation?: AllocationTrace;
	/** Input masks of the final population (FEATURE_INPUT_MASK_GENE). */
	inputMasks?: boolean[][];
	/** FEATURE_SHARED_TRUNK: weights (trunk + own head) and test score of each symbol of the group. */
	symbols?: Record<
		string,
		{ weights: Float32Array; bestFitnessMeta?: GenomeFitnessMeta }
	>;
}

/**
 * Runs one training session. The in-process default blocks the caller's event
 * loop; the composition root injects the worker-thread runner (issue #508).
 */
export type TrainingRunner = (
	windowSets: WindowSet[],
	settings: TrainingSettings,
	telemetry?: GaTelemetry,
	/** Aborted: the session ends after the genome being evaluated (ADR-0044). */
	signal?: AbortSignal
) => Promise<TrainingSessionResult>;
