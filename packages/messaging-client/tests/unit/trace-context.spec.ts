import { context, propagation } from "@opentelemetry/api";
import {
	runInMessageTraceContext,
	withTraceparent,
} from "../../src/shared/trace-context";

const TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
const METADATA = { topic: "market.test.event" } as never;

afterEach(() => {
	jest.restoreAllMocks();
});

describe("withTraceparent", () => {
	it("adds the traceparent of the active context", () => {
		jest.spyOn(propagation, "inject").mockImplementation((_ctx, carrier) => {
			(carrier as Record<string, string>).traceparent = TRACEPARENT;
		});

		expect(withTraceparent(METADATA)).toEqual({
			topic: "market.test.event",
			traceparent: TRACEPARENT,
		});
	});

	it("leaves the metadata unchanged without an active span", () => {
		expect(withTraceparent(METADATA)).toBe(METADATA);
	});
});

describe("runInMessageTraceContext", () => {
	it("runs in the current context without traceparent", () => {
		const withContext = jest.spyOn(context, "with");

		expect(runInMessageTraceContext({}, () => "done")).toBe("done");
		expect(withContext).not.toHaveBeenCalled();
	});
});
