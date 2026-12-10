import { propagation } from "@opentelemetry/api";
import { withTraceparent } from "../../src/shared/trace-context";

const TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

// Without an active span, and the extraction on delivery: covered through the consumer in bus.spec.
describe("withTraceparent", () => {
	it("adds the traceparent of the active context", () => {
		jest.spyOn(propagation, "inject").mockImplementation((_ctx, carrier) => {
			(carrier as Record<string, string>).traceparent = TRACEPARENT;
		});

		expect(withTraceparent({ topic: "market.test.event" } as never)).toEqual({
			topic: "market.test.event",
			traceparent: TRACEPARENT,
		});
		jest.restoreAllMocks();
	});
});
