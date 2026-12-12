import { CandleInterval } from "@trading-model/contracts/market-data.types";
import type { TradingSymbol } from "@trading-model/primitives/primitives";
import { logger } from "@trading-model/runtime-http/logger";
import {
	WorkerOrchestrator,
	type WorkerOrchestratorDeps,
} from "../../../application/worker-orchestrator";
import { SCRAPE_CYCLES_TOTAL } from "../../../config/metrics";
import { type NoOverlapTask, scheduleNoOverlap } from "./no-overlap";

export interface CronConfig {
	schedule: string;
	symbols: TradingSymbol[];
	deps: WorkerOrchestratorDeps;
}

export class ScrapeCronOrchestrator {
	private _workerOrchestrator: WorkerOrchestrator;
	private _task?: NoOverlapTask;

	constructor(private readonly _config: CronConfig) {
		this._workerOrchestrator = this._createWorker();
	}

	public start(): void {
		// Fresh cursors: after a lost lease, another collector moved them (ADR-0057).
		this._workerOrchestrator = this._createWorker();
		this._task = scheduleNoOverlap(
			"financial-scraper.scrape",
			this._config.schedule,
			(signal) => this._runCycle(signal),
			() => logger.warn("Previous execution still running")
		);
	}

	public async stop(): Promise<void> {
		await this._task?.stop();
	}

	private _createWorker(): WorkerOrchestrator {
		return new WorkerOrchestrator(
			this._config.symbols,
			CandleInterval.Min1,
			this._config.deps
		);
	}

	private async _runCycle(signal: AbortSignal): Promise<void> {
		try {
			await this._workerOrchestrator.executeAll(signal);
			SCRAPE_CYCLES_TOTAL.inc({ result: "success" });
		} catch (err) {
			logger.error("Batch execution failed", { error: err });
			SCRAPE_CYCLES_TOTAL.inc({ result: "error" });
		}
	}
}
