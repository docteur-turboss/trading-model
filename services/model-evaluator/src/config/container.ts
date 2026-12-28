import { EVENT_SUBSCRIBERS } from "@trading-model/contracts/event-routes";
import type BusClient from "@trading-model/messaging-client";
import { createServiceBusClient } from "@trading-model/messaging-client/create-bus-client";
import { ScraperClient } from "@trading-model/model-runtime/model-api/scraper-client";
import { ModelArtifactReader } from "@trading-model/model-runtime/model-artifact-reader";
import { ModelManifest } from "@trading-model/model-runtime/model-manifest";
import { ScraperSignalHistory } from "@trading-model/model-runtime/signals/scraper-signal-history";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import { buildTlsFromEnv } from "@trading-model/runtime-http/config/tls-paths";
import { createMessageHandler } from "../adapters/inbound/evaluation-subscriber";
import { createEvaluateModel } from "../application/evaluate-model";
import { createServer } from "../application/server";
import { ENV } from "./env";

export type ModelEvaluatorApp = Awaited<
	ReturnType<typeof createModelEvaluatorApp>
>;

export async function createModelEvaluatorApp() {
	const tls = buildTlsFromEnv(ENV);
	const evaluate = createEvaluateModel({
		trainer: new ModelArtifactReader(ModelManifest, ENV.TRAINER_MODEL_DIR),
		scraper: new ScraperClient(tls),
		signals: new ScraperSignalHistory(tls),
	});
	const server = await createServer();
	// A replay is synchronous and memory-hungry: one model at a time.
	const brokerMessage: BusClient = createServiceBusClient(ENV, 1);
	await brokerMessage.subscribe(
		[...(EVENT_SUBSCRIBERS[ServiceInstanceName.ModelEvaluatorService] ?? [])],
		createMessageHandler(evaluate)
	);
	return { server, brokerMessage };
}
