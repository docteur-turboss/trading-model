import { ServiceId } from "@trading-model/primitives/primitives";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";

export const DEFAULT_ACL: Record<ServiceInstanceName, readonly ServiceId[]> = {
	// The owner reaches the page through the edge proxy (ADR-0100); the kind test reads it from the pod with its own SVID.
	[ServiceInstanceName.AdminInterfaceService]: [
		ServiceId.of("edge-proxy"),
		ServiceId.of("admin-interface"),
	],
	// api-gateway relays the public reads.
	[ServiceInstanceName.AuditLoggerService]: [ServiceId.of("api-gateway")],
	[ServiceInstanceName.FinancialScraperService]: [
		ServiceId.of("api-gateway"),
		// The data supply: the trainer reads its signals and market data (ADR-0036).
		ServiceId.of("trader-trainer"),
		// The replay of a published model reads its candle window (ADR-0079).
		ServiceId.of("model-evaluator"),
		// The decision consumer reads the candles it decides on (ADR-0087).
		ServiceId.of("decision-consumer"),
		// Risk/Execution marks its positions on the last closed candle (ADR-0064 §7).
		ServiceId.of("risk-execution"),
	],
	[ServiceInstanceName.TraderTrainerService]: [ServiceId.of("api-gateway")],
	// External traffic enters through the edge proxy (ADR-0018).
	[ServiceInstanceName.ApiGatewayService]: [ServiceId.of("edge-proxy")],
	// No caller: it reads training.model.published from the bus in process (ADR-0073).
	[ServiceInstanceName.ModelEvaluatorService]: [],
	// api-gateway relays the engine read (scope read); it otherwise only reads and sends (ADR-0087); /metrics and probes bypass the ACL.
	[ServiceInstanceName.DecisionConsumerService]: [ServiceId.of("api-gateway")],
	// api-gateway relays the kill switch and reduce routes (scope risk:admin; re-arm: risk:rearm, ADR-0059); the operator reads /admin/status from the pod with the service's own SVID. Intents come from the decision consumer only (ADR-0064 §1, ADR-0087).
	[ServiceInstanceName.RiskExecutionService]: [
		ServiceId.of("risk-execution"),
		ServiceId.of("api-gateway"),
		ServiceId.of("decision-consumer"),
	],
};
