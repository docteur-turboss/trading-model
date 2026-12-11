import { TrainingEvent } from "@trading-model/contracts/training-events";
import { auditedTopics } from "../../../src/config/audited-topics";

describe("auditedTopics", () => {
	it("subscribes to the model publication", () => {
		expect(auditedTopics()).toContain(TrainingEvent.ModelPublished);
	});

	it("chains the promotion from N (new topic) and N-1 (old topic)", () => {
		expect(auditedTopics()).toEqual(
			expect.arrayContaining([
				"decision.promotion.loaded",
				"risk.promotion.loaded",
			])
		);
	});
});
