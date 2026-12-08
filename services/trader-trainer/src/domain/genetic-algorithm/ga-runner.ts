import type { GARunnerConfig } from "./generation-processor";
import { GenerationProcessor } from "./generation-processor";
import type { LamarckGenome } from "./genome";
import { checkTerminationConditions } from "./genome-control";
import type { DeepReadonly } from "./shared-types";

export type {
	GARunnerConfig,
	GenerationContext,
	WindowSet,
} from "./generation-processor";

export class GeneticAlgorithmRunner {
	public readonly processor: GenerationProcessor;

	constructor(private readonly _cfg: GARunnerConfig) {
		this.processor = new GenerationProcessor(_cfg);
	}

	public async run(): Promise<DeepReadonly<LamarckGenome>> {
		this.processor.initialise(this._cfg.initialControl);
		const startTime = Date.now();

		while (true) {
			const ctx = await this.processor.runGeneration(startTime);
			const { shouldStop } = checkTerminationConditions({
				...ctx,
				ctrl: ctx.gaControl,
			});
			if (this._cfg.signal?.aborted || shouldStop) {
				break;
			}
		}

		await this.processor.selectOnAllSymbols();
		return this.processor.lastBestGenome ?? this.processor.population[0];
	}
}
