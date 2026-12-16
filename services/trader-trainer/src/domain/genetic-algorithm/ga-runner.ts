import { GenerationProcessor } from "./generation-processor";
import type { GARunnerConfig } from "./generation-types";
import type { LamarckGenome } from "./genome";
import { checkTerminationConditions } from "./genome-control";
import type { DeepReadonly } from "./shared-types";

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
			const stop = checkTerminationConditions({
				...ctx,
				ctrl: ctx.gaControl,
			});
			if (stop.shouldStop && stop.reason === "Time budget exceeded") {
				this._cfg.telemetry?.timeBudgetExceeded();
			}
			// The signal is also read between genomes (GenerationProcessor shouldStop).
			if (this._cfg.signal?.aborted || stop.shouldStop) {
				break;
			}
		}

		await this.processor.selectOnAllSymbols(startTime);
		return this.processor.lastBestGenome ?? this.processor.population[0];
	}
}
