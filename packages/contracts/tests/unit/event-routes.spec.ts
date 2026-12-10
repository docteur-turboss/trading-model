import { describe, expect, it } from "@jest/globals";
import { ServiceInstanceName } from "@trading-model/primitives/service-instance-name";
import { isExpectedPublisher } from "../../src/event-routes";
import { RiskEvent } from "../../src/risk-events";
import { TrainingEvent } from "../../src/training-events";

const TRAINER = ServiceInstanceName.TraderTrainerService;

describe("isExpectedPublisher", () => {
	it.each([
		// A listed publisher of a known topic.
		[TrainingEvent.ModelPublished, TRAINER, true],
		// A known topic published under another name.
		[RiskEvent.KillSwitchEngaged, TRAINER, false],
		// A topic absent from the table.
		["unknown.topic", "anyone", false],
	])("%s from %s: %p", (topic, publisher, expected) => {
		expect(isExpectedPublisher(topic, publisher)).toBe(expected);
	});
});
