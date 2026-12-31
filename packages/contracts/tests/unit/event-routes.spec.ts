import { describe, expect, it } from "@jest/globals";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import { AdminEvent } from "../../src/admin-events";
import { DecisionEvent } from "../../src/decision-events";
import { EVENT_SUBSCRIBERS, isExpectedPublisher } from "../../src/event-routes";
import { RiskEvent } from "../../src/risk-events";
import { TrainingEvent } from "../../src/training-events";

const TRAINER = ServiceInstanceName.TraderTrainerService;

describe("isExpectedPublisher", () => {
	it.each([
		// A listed publisher of a known topic.
		[TrainingEvent.ModelPublished, TRAINER, true],
		[
			AdminEvent.ActionRecorded,
			ServiceInstanceName.AdminInterfaceService,
			true,
		],
		// A known topic published under another name.
		[RiskEvent.KillSwitchEngaged, TRAINER, false],
		// A topic absent from the table.
		["unknown.topic", "anyone", false],
	])("%s from %s: %p", (topic, publisher, expected) => {
		expect(isExpectedPublisher(topic, publisher)).toBe(expected);
	});
});

it("audit-logger chains the promotion from N and from N-1", () => {
	expect(EVENT_SUBSCRIBERS[ServiceInstanceName.AuditLoggerService]).toEqual(
		expect.arrayContaining(Object.values(DecisionEvent))
	);
});
