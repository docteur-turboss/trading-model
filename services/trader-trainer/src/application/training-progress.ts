import {
	type GaTelemetry,
	NoopGaTelemetry,
} from "../domain/genetic-algorithm/ga-telemetry";

/** Stage of a training cycle (ADR-0076): the asset model, then the models above it. */
export type TrainingStage = "asset" | "analyst" | "sector" | "allocator";

export interface TrainingProgress {
	training: boolean;
	stage: TrainingStage | null;
	sector: string | null;
	/** Best fitness of the stage in flight; of the last stage that ran when idle; null before any. */
	bestScore: number | null;
	startedAt: string | null;
	endedAt: string | null;
}

/** Where the training in flight stands, and how the last one ended. */
export class TrainingTracker {
	private _state: TrainingProgress = {
		training: false,
		stage: null,
		sector: null,
		bestScore: null,
		startedAt: null,
		endedAt: null,
	};

	begin(): void {
		this._state = {
			...this._state,
			training: true,
			bestScore: null,
			endedAt: null,
			startedAt: new Date().toISOString(),
		};
	}

	end(): void {
		this._state = {
			...this._state,
			training: false,
			stage: null,
			sector: null,
			endedAt: new Date().toISOString(),
		};
	}

	/** Enters a stage; its score starts again. */
	stage(stage: TrainingStage, sector: string | null = null): void {
		this._state = { ...this._state, stage, sector, bestScore: null };
	}

	snapshot(): TrainingProgress {
		return this._state;
	}

	/** `base` hooks plus the best score of each generation. */
	telemetry(base: GaTelemetry = NoopGaTelemetry): GaTelemetry {
		return {
			...base,
			bestFitnessUpdated: (fitness) => {
				if (Number.isFinite(fitness)) {
					this._state = { ...this._state, bestScore: fitness };
				}
			},
		};
	}
}
