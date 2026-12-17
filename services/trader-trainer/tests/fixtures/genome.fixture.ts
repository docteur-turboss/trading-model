import { EpisodeScores } from "@trading-model/model-runtime/episode-scores";
import type { PositiveInt, Ratio } from "@trading-model/primitives/primitives";
import { createDefaultGenome } from "../../src/domain/genetic-algorithm/factory";
import type {
	GenomeFitnessMeta,
	LamarckGenome,
} from "../../src/domain/genetic-algorithm/genome";
import type { DeepReadonly } from "../../src/domain/genetic-algorithm/shared-types";

export function makeMinimalBestGenome(): DeepReadonly<LamarckGenome> {
	return createDefaultGenome(
		"test-best",
		5 as PositiveInt
	) as DeepReadonly<LamarckGenome>;
}

export function makeMinimalFitnessMeta(): GenomeFitnessMeta {
	return {
		efficiencyScore: 1.5 as Ratio,
		rawScores: new EpisodeScores([1.0, 1.2, 1.4, 1.6, 1.8]),
	};
}
