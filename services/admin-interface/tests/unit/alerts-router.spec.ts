import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import express from "express";
import { createAlertsRouter } from "../../src/adapters/inbound/alerts-router";

const alert = (fingerprint: string, service: string) => ({
	fingerprint,
	service,
	labels: {},
	name: "n",
	severity: "critical",
	summary: "",
	text: null,
	startsAt: "2026-01-01T00:00:00Z",
});
let alertsDown = false;
let lokiDown = false;
let historyDown = false;
const server = express()
	.use(
		createAlertsRouter(
			{
				get: async () => {
					if (alertsDown) {
						throw new Error("am");
					}
					return [alert("a", "api-gateway"), alert("b", "")];
				},
			},
			{
				around: async (service) => {
					if (lokiDown) {
						throw new Error("loki");
					}
					return [`line of ${service}`];
				},
			},
			{
				get: async () => {
					if (historyDown) {
						throw new Error("prom");
					}
					return {
						since: "2026-01-01T00:00:00.000Z",
						alerts: [
							{
								name: "Gone",
								service: "api-gateway",
								labels: {},
								startsAt: "2026-01-01T00:01:00.000Z",
							} as never,
							{
								name: "Gone",
								service: "scraper",
								labels: { source: "edgar" },
								startsAt: "2026-01-01T00:01:00.000Z",
							} as never,
						],
					};
				},
			}
		)
	)
	.listen(0);
const get = async (path: string) => {
	const res = await fetch(
		`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`
	);
	return { status: res.status, body: await res.json() };
};

describe("alerts router", () => {
	beforeAll(() => new Promise((r) => server.once("listening", r)));
	afterAll(() => new Promise((r) => server.close(r)));

	it("lists alerts, 502 when Alertmanager is down", async () => {
		expect((await get("/api/alerts")).body.alerts).toHaveLength(2);
		alertsDown = true;
		expect((await get("/api/alerts")).status).toBe(502);
		expect((await get("/api/alerts/a/logs")).status).toBe(502);
		alertsDown = false;
	});

	it.each([
		["a", 200, { service: "api-gateway", lines: ["line of api-gateway"] }],
		["b", 200, { service: null, lines: [] }],
		["zzz", 404, { error: "Alert not firing" }],
	])("logs of %s", async (fp, status, body) => {
		expect(await get(`/api/alerts/${fp}/logs`)).toEqual({ status, body });
	});

	it("ended alert logs: from the history, never from the query", async () => {
		const q = "name=Gone&startsAt=2026-01-01T00:01:00.000Z&service=";
		expect((await get(`/api/alerts/ended/logs?${q}api-gateway`)).body).toEqual({
			service: "api-gateway",
			lines: ["line of api-gateway"],
		});
		const edgar = `${q}scraper&etiquettes=${encodeURIComponent('{"source":"edgar"}')}`;
		expect((await get(`/api/alerts/ended/logs?${edgar}`)).body.service).toBe(
			"scraper"
		);
		expect((await get(`/api/alerts/ended/logs?${q}scraper`)).status).toBe(404);
		expect(
			(await get("/api/alerts/ended/logs?name=Nope&startsAt=x")).status
		).toBe(404);
	});

	it("502 when Loki is down", async () => {
		lokiDown = true;
		expect(await get("/api/alerts/a/logs")).toEqual({
			status: 502,
			body: { error: "Loki unreachable" },
		});
	});

	it("history: the coverage start, 502 when Prometheus is down", async () => {
		expect((await get("/api/alerts/history")).body.since).toBe(
			"2026-01-01T00:00:00.000Z"
		);
		historyDown = true;
		expect(await get("/api/alerts/history")).toEqual({
			status: 502,
			body: { error: "Prometheus unreachable" },
		});
	});
});
