import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { trace } from "@opentelemetry/api";
import { CorrelationId } from "@trading-model/primitives/primitives";
import { runWithCorrelationId } from "@trading-model/runtime-http/correlation-id";
import { formatLogEntry } from "../../../src/console-formatter";

describe("formatLogEntry", () => {
	const timestamp = new Date("2024-01-15T10:30:00.000Z").getTime();

	it.each([
		["without context", undefined, ""],
		[
			"with context merged into the record",
			{ error: "timeout", id: 42 },
			',"error":"timeout","id":42',
		],
	])("should format log entry %s", (_name, context, tail) => {
		const entry = { label: "INFO", timestamp, message: "hello", context };
		expect(formatLogEntry(entry)).toBe(
			`{"ts":"2024-01-15T10:30:00.000Z","level":"INFO","msg":"hello"${tail}}`
		);
	});

	it("flattens a nested context object, top-level keys win, undefined dropped, redacted", () => {
		const out = JSON.parse(
			formatLogEntry({
				label: "INFO",
				timestamp,
				message: "m",
				context: {
					id: 1,
					context: { id: 2, a: "x", b: undefined, password: "p" },
				} as never,
			})
		);
		expect(out).toMatchObject({ id: 1, a: "x" });
		expect(out).not.toHaveProperty("context");
		expect(out).not.toHaveProperty("b");
		expect(out.password).not.toBe("p");
	});

	describe("ambient fields", () => {
		const base = { label: "INFO", timestamp, message: "m" };
		const parse = (c?: Record<string, string | undefined>) =>
			JSON.parse(formatLogEntry({ ...base, context: c as never }));
		const correlated = (c?: Record<string, string | undefined>) =>
			runWithCorrelationId(CorrelationId.of("corr-1"), () => parse(c));
		const setService = (service: string, instance: string) => {
			process.env.SERVICE_NAME = service;
			process.env.INSTANCE_ID = instance;
		};
		const spanContext = {
			traceId: "0af7651916cd43dd8448eb211c80319c",
			spanId: "b7ad6b7169203331",
			traceFlags: 1,
		};

		afterEach(() => {
			jest.restoreAllMocks();
			delete process.env.SERVICE_NAME;
			delete process.env.INSTANCE_ID;
		});

		it("adds service and instance from the environment", () => {
			setService("api-gateway", "gw-1");
			expect(parse()).toMatchObject({
				service: "api-gateway",
				instance: "gw-1",
			});
		});

		it("adds correlationId inside the async context only", () => {
			expect(parse()).not.toHaveProperty("correlationId");
			expect(correlated()).toMatchObject({ correlationId: "corr-1" });
		});

		it("adds trace_id and span_id with an active span, omits them otherwise", () => {
			expect(parse()).not.toHaveProperty("trace_id");
			// No OTel SDK/context manager in unit tests: stub the active span.
			jest
				.spyOn(trace, "getActiveSpan")
				.mockReturnValue(trace.wrapSpanContext(spanContext));
			expect(parse()).toMatchObject({
				trace_id: spanContext.traceId,
				span_id: spanContext.spanId,
			});
		});

		it("lets an explicit context field win over the ambient one", () => {
			expect(correlated({ correlationId: "x" }).correlationId).toBe("x");
		});

		it("never lets context override service and instance", () => {
			setService("audit-logger", "mm-1");
			expect(parse({ service: "dest", instance: "other" })).toMatchObject({
				service: "audit-logger",
				instance: "mm-1",
			});
		});

		it("keeps context service when SERVICE_NAME is unset", () => {
			expect(parse({ service: "explicit" }).service).toBe("explicit");
		});

		it("does not let an undefined context value erase an ambient field", () => {
			const out = correlated({ correlationId: undefined });
			expect(out.correlationId).toBe("corr-1");
		});
	});
});
