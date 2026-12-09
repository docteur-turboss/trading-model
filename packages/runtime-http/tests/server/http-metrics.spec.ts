import { trace } from "@opentelemetry/api";
import express from "express";
import promClient from "prom-client";
import { httpMetricsMiddleware, UNMATCHED_ROUTE } from "../../src/http-metrics";
import {
	createMetricsHandler,
	metricsHandler,
} from "../../src/metrics-handler";
import { outboundRequestDurationSeconds } from "../../src/outbound-metrics";
import { get } from "./support/get";

type Value = promClient.MetricValue<string> & { metricName?: string };

async function values(name: string, registry = promClient.register) {
	const found = (await registry.getMetricsAsJSON()).find(
		(m) => m.name === name
	);
	if (!found) {
		throw new Error(`metric ${name} not registered`);
	}
	return (found as unknown as { values: Value[] }).values;
}

async function histogramLabels(suffix: string, label: string) {
	const name = "http_request_duration_seconds";
	return (await values(name))
		.filter((v) => v.metricName === `${name}_${suffix}`)
		.map((v) => v.labels[label]);
}

function buildApp(): express.Application {
	const app = express();
	app.use(httpMetricsMiddleware);
	const router = express.Router();
	router.get("/instances/:id", (_req, res) => {
		res.status(500).send("boom");
	});
	app.use("/v1", router);
	app.get(["/v2/items/:id", "/items/:id", "/ok"], (_req, res) => {
		res.send("ok");
	});
	app.use("/proxied", (_req, res) => {
		res.locals.routeLabel = "/v1/svc/items/:id";
		res.send("ok");
	});
	return app;
}

describe("httpMetricsMiddleware", () => {
	beforeEach(() => {
		promClient.register.resetMetrics();
	});

	it.each([
		[
			"its route pattern, not the raw URL",
			["/v1/instances/abc-123", "/v1/instances/def-456"],
			"/v1/instances/:id",
			"500",
		],
		[
			"the first path of a route mounted on several",
			["/v2/items/1", "/items/2"],
			"/v2/items/:id",
			"200",
		],
		[
			"the pattern a handler left in res.locals.routeLabel",
			["/proxied/1", "/proxied/2"],
			"/v1/svc/items/:id",
			"200",
		],
		[
			"one series for every unmatched URL",
			["/wp-login.php", "/.env"],
			UNMATCHED_ROUTE,
			"404",
		],
	])("labels a request with %s", async (_name, urls, path, status) => {
		const app = buildApp();
		for (const url of urls) {
			await get(app, url);
		}

		expect(await values("http_requests_total")).toEqual([
			expect.objectContaining({
				labels: { method: "GET", path, status },
				value: 2,
			}),
		]);
	});

	it.each([
		["under a valid span", "0af7651916cd43dd8448eb211c80319c", true],
		["without a valid span", "00000000000000000000000000000000", false],
	])("exemplar trace_id %s: %s -> %s", async (_name, traceId, expected) => {
		const spy = jest.spyOn(trace, "getActiveSpan").mockReturnValue({
			spanContext: () => ({
				traceId,
				spanId: "b7ad6b7169203331",
				traceFlags: 1,
			}),
		} as never);
		await get(buildApp(), "/ok");
		spy.mockRestore();

		const text = await promClient.register.metrics();
		expect(text.includes(`# {trace_id="${traceId}"}`)).toBe(expected);
	});

	it("records latency by status class, with buckets above the 5s alert threshold", async () => {
		const app = buildApp();
		await get(app, "/ok");
		await get(app, "/v1/instances/abc");

		expect(await histogramLabels("bucket", "le")).toEqual(
			expect.arrayContaining([10, 30, "+Inf"])
		);
		const classes = await histogramLabels("count", "status_class");
		expect(classes.sort()).toEqual(["2xx", "5xx"]);
	});

	it("brings the in-flight gauge back to zero once the response is closed", async () => {
		await get(buildApp(), "/ok");
		await new Promise((resolve) => setImmediate(resolve));

		expect((await values("http_requests_in_flight"))[0]?.value).toBe(0);
	});
});

describe("build_info", () => {
	it("is a gauge at 1 with service, version and git_sha labels", async () => {
		// resetMetrics() in the other suite clears it: load module and prom-client afresh.
		process.env.SERVICE_NAME = "svc-x";
		process.env.BUILD_VERSION = "1.2.3";
		process.env.GIT_SHA = "abc123";
		await jest.isolateModulesAsync(async () => {
			require("../../src/http-metrics");
			const { register } = require("prom-client");

			expect(await values("build_info", register)).toEqual([
				expect.objectContaining({
					value: 1,
					labels: { service: "svc-x", version: "1.2.3", git_sha: "abc123" },
				}),
			]);
		});
	});
});

describe("metrics handlers", () => {
	it("serves the default registry with its content type", async () => {
		const res = await get(express().use(metricsHandler), "/metrics");

		expect(res.type).toBe(promClient.register.contentType);
		expect(res.body).toContain("http_requests_total");
	});

	it("should answer 500 with the message when collecting metrics fails", async () => {
		const registry = {
			contentType: "text/plain",
			metrics: jest.fn().mockRejectedValue(new Error("collect failed")),
		};
		const handler = createMetricsHandler(registry as never);

		const res = await get(express().use(handler), "/metrics");

		expect(res.status).toBe(500);
		expect(res.body).toBe("collect failed");
	});
});

describe("outboundRequestDurationSeconds", () => {
	it("has finite buckets up to the longest outbound timeout (10 s)", () => {
		const { upperBounds } = outboundRequestDurationSeconds as unknown as {
			upperBounds: number[];
		};
		expect(
			Math.max(...upperBounds.filter(Number.isFinite))
		).toBeGreaterThanOrEqual(10);
	});
});
