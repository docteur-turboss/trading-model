import "./telemetry";
import { ScraperClient } from "@trading-model/model-runtime/model-api/scraper-client";
import { ScraperSignalHistory } from "@trading-model/model-runtime/signals/scraper-signal-history";
import { DurationMs } from "@trading-model/primitives/primitives";
import { createBootstrap } from "@trading-model/runtime-http/bootstrap";
import { buildTlsFromEnv } from "@trading-model/runtime-http/config/tls-paths";
import { shutdownTelemetry } from "@trading-model/runtime-http/telemetry";
import { ScraperCandleHistory } from "../adapters/outbound/scraper-candle-history";
import { createTraderTrainerContainer } from "../config/container";
import { ENV } from "../config/env";
import { busClient } from "../config/message-manager";
import { createServer } from "./server";

const { trainer, trainingLoop, symbols, models } = createTraderTrainerContainer(
	ENV,
	new ScraperCandleHistory(new ScraperClient(buildTlsFromEnv(ENV))),
	new ScraperSignalHistory(buildTlsFromEnv(ENV))
);

createBootstrap({
	name: "Trader Trainer",
	createServer: () => createServer(trainer, { models }),
	onStart: async () => {
		await trainer.rehydrate(symbols);

		// One pod (Deployment strategy Recreate): the old one has stopped training.
		trainingLoop.start({
			symbols,
			intervalMs: ENV.TRAINER_INTERVAL_MS,
			maxDataAgeMs: ENV.TRAINER_MAX_DATA_AGE_MS,
		});
	},
	// Grace 120 s: close 5 s + onStop 60 s, 100 s + 5 s forced exit.
	shutdown: {
		onStopTimeoutMs: DurationMs.of(60_000),
		deadlineMs: DurationMs.of(100_000),
	},
	onStop: async () => {
		// Before leaving discovery: the model of the session ended early is
		// published on the bus.
		await trainingLoop.stop();
		await busClient.stop();
		await shutdownTelemetry();
	},
});
