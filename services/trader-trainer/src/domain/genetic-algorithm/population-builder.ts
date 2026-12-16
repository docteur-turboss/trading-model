import type { PositiveInt } from "@trading-model/primitives/primitives";
import { createDefaultGenome } from "./factory";
import type { GAControlGenome, LamarckGenome } from "./genome";
import type { EventDrivenMode } from "./genome-rl/types";
import { type DeepReadonly, deepFreeze } from "./shared-types";
import { makeGenomeId } from "./utils";

export function createInitialPopulation(
	ctrl: DeepReadonly<GAControlGenome>,
	eventDriven: EventDrivenMode = false,
	inputDim?: number,
	maskGroups?: number
): DeepReadonly<LamarckGenome>[] {
	return Array.from({ length: ctrl.population.size }, (_unused, index) => {
		const baseGenome = createDefaultGenome(
			makeGenomeId(0, index),
			0 as PositiveInt,
			eventDriven,
			inputDim,
			maskGroups
		) as LamarckGenome;
		return deepFreeze({
			...baseGenome,
			gaControl: ctrl,
			trainedWeights: undefined,
		}) as DeepReadonly<LamarckGenome>;
	});
}
