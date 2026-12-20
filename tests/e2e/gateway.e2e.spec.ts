import { describe, expect, it } from "@jest/globals";
import { apiRequest, externalRequest } from "./helpers";

/** External clients reach the gateway through the edge proxy (/v1 -> gateway). */
describe("API Gateway E2E", () => {
	it.each<[string, Record<string, string>]>([
		["proxy requests without an API key", {}],
		["an unknown API key", { "x-api-key": "not-a-key" }],
	])("rejects %s", async (_name, headers) => {
		const { status } = await externalRequest(
			"/v1/trader-trainer/training-status",
			{ headers }
		);
		expect(status).toBe(401);
	});

	it("proxies to a service by its DNS name, no registry (ADR-0072)", async () => {
		const { status, body } = await apiRequest(
			"/v1/trader-trainer/training-status"
		);
		expect(status).toBe(200);
		expect(JSON.parse(body)).toHaveProperty("data.training");
	});

	it.each([
		[
			"no longer serves financial-scraper under /v1 (breaking change of 3.0.0)",
			"/v1/financial-scraper/candles/symbols/BTCUSDT",
			404,
		],
		["answers 404 for an unknown service", "/v1/nonexistent-service/ping", 404],
	])("%s", async (_name, path, expected) => {
		expect((await apiRequest(path)).status).toBe(expected);
	});

	it("routes a canonical service name", async () => {
		const { status, body } = await apiRequest(
			"/v2/financial-scraper/candles/symbols/BTCUSDT"
		);
		expect(status).toBe(200);
		expect(body).toContain("BTCUSDT");
	});

	it("serves the signals of an asset, every dimension (ADR-0036)", async () => {
		const { status, body } = await apiRequest(
			"/v2/financial-scraper/signals/assets/WHEAT?from=2026-01-01&to=2100-01-01"
		);
		expect(status).toBe(200);
		// CI never calls the real sources (SIGNAL_COLLECTION_ENABLED=false): no signal yet.
		expect(JSON.parse(body)).toMatchObject({
			asset: { id: "WHEAT", sector: "agriculture" },
			signals: [],
			truncated: false,
		});
	});

	it("lists the registry assets and sources, without key variables", async () => {
		const { status, body } = await apiRequest(
			"/v2/financial-scraper/signals/sources"
		);
		expect(status).toBe(200);
		expect(JSON.parse(body).sources[0]).toHaveProperty("termsUrl");
	});

	// Service-to-service routes of scripts/api-contract.mjs SERVICE_TO_SERVICE, none in PUBLIC_ROUTES.
	it.each([
		["/v1/risk-execution/intents", "POST"],
		["/v1/risk-execution/positions/BTCUSDT", "GET"],
		["/v2/financial-scraper/candles/latest", "GET"],
	])("does not lend its identity to %s (%s)", async (path, method) => {
		// The gateway calls services with its own SVID: service-to-service
		// routes stay out of reach of API clients.
		const { status } = await apiRequest(path, {
			method,
			// fetch refuses a body on GET.
			...(method === "GET"
				? {}
				: { body: { serviceName: "api-gateway", ip: "10.0.0.9", port: 22 } }),
		});
		expect(status).toBe(404);
	});
});
