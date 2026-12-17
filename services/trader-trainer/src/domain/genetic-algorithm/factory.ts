import type {
	GenomeId,
	PositiveInt,
} from "@trading-model/primitives/primitives";
import { createCrossoverGenome, createGAControlGenome } from "./genome-control";
import type { Genome } from "./genome-fitness";
import { createMutationGenome } from "./genome-mutation";
import { createNetworkGenome } from "./genome-network/create";
import { createRLGenome } from "./genome-rl/create";
import type { EventDrivenMode } from "./genome-rl/types";

export function createDefaultGenome(
	id: string,
	generation = 0 as PositiveInt,
	eventDriven: EventDrivenMode = false,
	inputDim?: number,
	maskGroups?: number
): Genome {
	return {
		id: id as GenomeId,
		generation: generation as PositiveInt,
		network: createNetworkGenome(eventDriven, inputDim, maskGroups),
		rl: createRLGenome(eventDriven),
		mutation: createMutationGenome(),
		crossover: createCrossoverGenome(),
		gaControl: createGAControlGenome(),
	};
}
