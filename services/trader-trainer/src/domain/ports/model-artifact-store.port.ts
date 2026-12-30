import type { AllocationTrace } from "../genetic-algorithm/allocator";
import type {
	ModelManifest,
	ModelSummary,
	NewModelArtifact,
} from "../model-artifact";

/** Where trained agents are kept (ADR-0022). */
export interface ModelArtifactStorePort {
	/** Writes a new immutable version and applies the retention. */
	save(artifact: NewModelArtifact): Promise<ModelSummary>;
	/** Versions of a symbol, newest first. */
	list(symbol: string): Promise<ModelSummary[]>;
	/** Versions on disk, readable or not: the attempt rank counts each one. */
	count(symbol: string): Promise<number>;
	latest(symbol: string): Promise<ModelManifest | undefined>;
	manifest(symbol: string, version: string): Promise<ModelManifest | undefined>;
	/** Shares of an allocator version on its validation segment; absent for other versions. */
	allocation(
		symbol: string,
		version: string
	): Promise<AllocationTrace | undefined>;
}
