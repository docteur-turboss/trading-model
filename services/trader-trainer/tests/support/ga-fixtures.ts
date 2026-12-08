import { FeatureVector } from "@trading-model/model-runtime/feature-vector";
import { Cash, Price } from "@trading-model/primitives/primitives";
import { createDefaultGenome } from "../../src/domain/genetic-algorithm/factory";
import type { LamarckGenome } from "../../src/domain/genetic-algorithm/genome";
import type { RLBackend } from "../../src/domain/genetic-algorithm/rl-backend";
import type { DeepReadonly } from "../../src/domain/genetic-algorithm/shared-types";

export type Genome = DeepReadonly<LamarckGenome>;

export const marketStep = (values = [0.5, 0.5, 0.5], price = 100) => ({
	features: FeatureVector.fromFloat32Array(new Float32Array(values)),
	price: Price.of(price),
});

/** A backend that does nothing; each spec overrides what it observes. */
export const stubBackend = (overrides: Partial<RLBackend> = {}): RLBackend => ({
	forwardPass: () => new Float32Array(3),
	step: () => ({ reward: 1, action: 0, state: new Float32Array(3) }),
	remember: () => undefined,
	replay: () => undefined,
	getWeights: () => new Float32Array([0.1, 0.2]),
	setWeights: () => undefined,
	getPnL: () => Cash.of(50),
	resetEpisode: () => undefined,
	...overrides,
});

/** `base` with some RL genes replaced; object genes are merged one level deep. */
export function genomeWithRl(
	patch: Record<string, unknown>,
	base = createDefaultGenome("g0_0") as Genome
): Genome {
	const rl: Record<string, unknown> = { ...base.rl };
	for (const [gene, value] of Object.entries(patch)) {
		rl[gene] =
			typeof value === "object" ? { ...(rl[gene] as object), ...value } : value;
	}
	return { ...base, rl } as unknown as Genome;
}
