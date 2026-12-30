import { EngineState } from "../../src/domain/engine-state";

describe("EngineState", () => {
	it("answers the reason, not an error, while nothing has decided", () => {
		expect(new EngineState(false).read("full")).toEqual({
			decided: false,
			reason: "no-promoted-model",
		});
		expect(new EngineState(true).read("sectors")).toEqual({
			decided: false,
			reason: "no-decision-yet",
		});
	});
});
