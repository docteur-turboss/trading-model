/**
 * Observability hooks of the GA engine.
 *
 * Keeps the engine free of metrics libraries: the composition root binds these
 * hooks to Prometheus (config/container.ts); the default is a no-op.
 */
export interface GaTelemetry {
	generationStarted(generation: number): void;
	stagnationUpdated(stagnation: number): void;
	evaluationFailed(reason: string): void;
	/** One genome evaluated on every window: duration of that evaluation in ms. */
	genomeEvaluated(durationMs: number): void;
	/** Best fitness of the run after each generation. */
	bestFitnessUpdated?(fitness: number): void;
	/** A run ended because its time budget was spent. */
	timeBudgetExceeded(): void;
	/** Heap used by the training worker isolate (bytes), sampled each generation; worker runs only. */
	workerHeapUsed?(bytes: number): void;
}

const noop = () => {
	// Intentional no-op.
};

export const NoopGaTelemetry: GaTelemetry = {
	generationStarted: noop,
	stagnationUpdated: noop,
	evaluationFailed: noop,
	genomeEvaluated: noop,
	timeBudgetExceeded: noop,
};
