import { EVENT_SUBSCRIBERS } from "@trading-model/contracts/event-routes";
import BusClient from "@trading-model/messaging-client";
import { busJournalFromEnv } from "@trading-model/messaging-client/create-message-manager";
import { ScraperClient } from "@trading-model/model-runtime/model-api/scraper-client";
import { TrainerClient } from "@trading-model/model-runtime/model-api/trainer-client";
import { ModelManifest } from "@trading-model/model-runtime/model-manifest";
import { InstanceId } from "@trading-model/primitives/primitives";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import { buildTlsFromEnv } from "@trading-model/runtime-http/config/tls-paths";
import { createMessageHandler } from "../adapters/inbound/evaluation-subscriber";
import { FileEvaluationStore } from "../adapters/outbound/file-evaluation-store";
import { createEvaluateModel } from "../application/evaluate-model";
import { createServer } from "../application/server";
import { ENV } from "../infrastructure/config/env";
import { FIND_A_SERVICE } from "./address-manager";

export type ModelEvaluatorApp = Awaited<
	ReturnType<typeof createModelEvaluatorApp>
>;

/** Wires the service: evaluation store, trainer and scraper clients, HTTP server and the model topic subscription. */
export async function createModelEvaluatorApp() {
	const tls = buildTlsFromEnv(ENV);
	const evaluate = createEvaluateModel({
		store: new FileEvaluationStore(ENV.EVALUATIONS_DIR),
		trainer: new TrainerClient(
			tls,
			FIND_A_SERVICE,
			ModelManifest,
			ENV.TRAINER_MODEL_DIR
		),
		scraper: new ScraperClient(tls, FIND_A_SERVICE),
	});
	const server = await createServer();
	const brokerMessage = new BusClient({
		journal: busJournalFromEnv(ENV),
		instanceId: InstanceId.of(ENV.INSTANCE_ID),
		serviceName: ServiceInstanceName.ModelEvaluatorService,
	});
	await brokerMessage.subscribe(
		[...(EVENT_SUBSCRIBERS[ServiceInstanceName.ModelEvaluatorService] ?? [])],
		createMessageHandler(evaluate)
	);
	return { server, brokerMessage };
}
