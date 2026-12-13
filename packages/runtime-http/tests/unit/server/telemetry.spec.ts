const mockNodeSDK = jest.fn().mockImplementation(() => ({
	start: jest.fn(),
	shutdown: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@opentelemetry/sdk-node", () => ({
	NodeSDK: mockNodeSDK,
}));

const mockOtlpExporter = jest.fn();
jest.mock("@opentelemetry/exporter-trace-otlp-http", () => ({
	OTLPTraceExporter: mockOtlpExporter,
}));

import { shutdownTelemetry, startTelemetry } from "../../../src/telemetry";

describe("telemetry", () => {
	const SAVED_ENV = { ...process.env };

	beforeEach(() => {
		jest.clearAllMocks();
	});

	afterEach(() => {
		process.env = { ...SAVED_ENV };
	});

	it("stays off when OTEL_EXPORTER_OTLP_ENDPOINT is unset or empty", async () => {
		delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
		startTelemetry("api-gateway" as never);
		process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "";
		startTelemetry("api-gateway" as never);

		expect(mockNodeSDK).not.toHaveBeenCalled();
		await expect(shutdownTelemetry()).resolves.toBeUndefined();
	});

	it("starts traces only, to the endpoint of the environment, then shuts down", async () => {
		process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://collector:4318";
		startTelemetry("api-gateway" as never);

		expect(mockNodeSDK).toHaveBeenCalledWith(
			expect.objectContaining({ metricReaders: [], logRecordProcessors: [] })
		);
		expect(mockOtlpExporter).toHaveBeenCalledWith({
			url: "http://collector:4318/v1/traces",
			timeoutMillis: 2000,
		});
		const sdk = mockNodeSDK.mock.results[0].value;
		expect(sdk.start).toHaveBeenCalledTimes(1);

		await shutdownTelemetry();
		expect(sdk.shutdown).toHaveBeenCalledTimes(1);
	});
});
