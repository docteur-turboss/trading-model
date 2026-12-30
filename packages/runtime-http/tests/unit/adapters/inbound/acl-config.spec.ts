import { describe, expect, it } from "@jest/globals";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import { DEFAULT_ACL } from "../../../../src/acl-config";

describe("DEFAULT_ACL", () => {
	it.each([
		// Models are read on the artifact volume (ADR-0089).
		[ServiceInstanceName.TraderTrainerService, ["api-gateway"]],
		[ServiceInstanceName.AuditLoggerService, ["api-gateway"]],
		[ServiceInstanceName.ApiGatewayService, ["edge-proxy"]],
		[
			ServiceInstanceName.AdminInterfaceService,
			["edge-proxy", "admin-interface"],
		],
		// Only the decision consumer (and the operator) sends intents.
		[
			ServiceInstanceName.RiskExecutionService,
			["risk-execution", "api-gateway", "decision-consumer"],
		],
	])("should allow exactly the listed callers on %s", (service, callers) => {
		expect(DEFAULT_ACL[service]).toEqual(callers);
	});

	// The trainer inputs change in the trainer only (ADR-0036).
	it.each(["trader-trainer", "decision-consumer"])(
		"should let %s read the data supply",
		(caller) => {
			expect(
				DEFAULT_ACL[ServiceInstanceName.FinancialScraperService]
			).toContain(caller);
		}
	);

	it("should have at least one ServiceId per service but those nobody calls", () => {
		const uncalled: string[] = [
			ServiceInstanceName.ModelEvaluatorService,
			ServiceInstanceName.DecisionConsumerService,
		];
		for (const [service, entry] of Object.entries(DEFAULT_ACL)) {
			if (uncalled.includes(service)) {
				expect(entry).toEqual([]);
			} else {
				expect(entry.length).toBeGreaterThan(0);
			}
		}
	});
});
