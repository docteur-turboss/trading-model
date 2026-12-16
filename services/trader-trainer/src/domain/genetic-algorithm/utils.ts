import { NumericRange } from "@trading-model/primitives/numeric-range";
import type { GenomeId } from "@trading-model/primitives/primitives";

export function clamp(value: number, lo: number, hi: number): number {
	return Math.max(lo, Math.min(hi, value));
}

/**
 * Deterministic genome id: unique within a run because each generation
 * numbers its genomes from 0, and a seeded run replays the same ids.
 */
export function makeGenomeId(generation: number, index: number): GenomeId {
	return `g${generation}_${index}` as GenomeId;
}

/** Range of two drawn bounds, kept ordered. */
export const orderedRange = (lo: number, hi: number): NumericRange =>
	new NumericRange(Math.min(lo, hi - 1e-6), Math.max(hi, lo + 1e-6));
