import { jest } from "@jest/globals";
import { Trainer, type TrainerDeps } from "../../src/application/trainer";
import { runInProcess } from "../../src/application/training-session";
import { NoopGaTelemetry } from "../../src/domain/genetic-algorithm/ga-telemetry";
import type { MarketDataBuffer } from "../../src/domain/market-data-buffer";
import { SETTINGS } from "../support/app-fixtures";

const noModel = async () => undefined;

/** Trainer with inert doubles for every dependency a test does not override. */
export function makeTrainer(
	buffer: MarketDataBuffer,
	deps: Partial<TrainerDeps> = {}
): Trainer {
	return new Trainer(buffer, {
		settings: SETTINGS,
		publisher: { publish: jest.fn<(...a: any[]) => any>() },
		telemetry: NoopGaTelemetry,
		models: {
			save: jest.fn<(...a: any[]) => any>(),
			list: async () => [],
			count: async () => 0,
			latest: noModel,
			manifest: noModel,
			allocation: async () => undefined,
		},
		instanceId: "trader-trainer",
		runner: runInProcess,
		dailyCosts: () => undefined,
		...deps,
	});
}
