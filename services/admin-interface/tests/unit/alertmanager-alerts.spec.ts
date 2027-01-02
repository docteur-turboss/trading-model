import { join } from "node:path";
import { describe, expect, it, jest } from "@jest/globals";
import {
	createAlertmanagerAlerts,
	loadAlertTexts,
} from "../../src/adapters/outbound/alertmanager-alerts";
import { createLokiLogs } from "../../src/adapters/outbound/loki-logs";
import { createPrometheusHistory } from "../../src/adapters/outbound/prometheus-history";

const am = (
	alertname: string,
	severity: string,
	startsAt: string,
	labels: Record<string, string> = {}
) => ({
	labels: { alertname, severity, ...labels },
	annotations: { summary: `s-${alertname}` },
	startsAt,
});

describe("alertmanager alerts", () => {
	it("drops Watchdog, sorts by severity then age, reads only", async () => {
		const fetchFn = jest.fn<typeof fetch>(
			async () =>
				new Response(
					JSON.stringify([
						am("Late", "warning", "2026-01-02T00:00:00Z"),
						am("Watchdog", "none", "2026-01-01T00:00:00Z"),
						am("Old", "warning", "2026-01-01T00:00:00Z"),
						am("Crit", "critical", "2026-01-03T00:00:00Z"),
					])
				)
		);
		const alerts = await createAlertmanagerAlerts({
			url: "http://am:9093",
			texts: {},
			fetchFn,
		}).get();
		expect(alerts.map((a) => a.name)).toEqual(["Crit", "Old", "Late"]);
		const [url, init] = fetchFn.mock.calls[0];
		expect(String(url)).toContain("http://am:9093/api/v2/alerts?active=true");
		expect(init?.method).toBeUndefined();
	});

	it("attaches the texts of the real alert-texts.yml, null when unknown", async () => {
		const texts = loadAlertTexts(
			join(__dirname, "../../../../deploy/k8s/infra/config/alert-texts.yml")
		);
		const [known, unknown] = await createAlertmanagerAlerts({
			url: "http://am",
			texts,
			fetchFn: async () =>
				new Response(
					JSON.stringify([
						am("ServiceDown", "critical", "2026-01-01T00:00:00Z"),
						am("Nope", "warning", "2026-01-01T00:00:00Z"),
					])
				),
		}).get();
		expect(known.text?.titre).toBe("Un service ne répond plus");
		expect(known.text?.procedure).toContain("runbook-service-down.md");
		expect(unknown.text).toBeNull();
	});

	it("keeps the labels that say what is touched, such as the source", async () => {
		const [alert] = await createAlertmanagerAlerts({
			url: "http://am",
			texts: {},
			fetchFn: async () =>
				new Response(
					JSON.stringify([
						am("SignalCollectionFailing", "warning", "2026-01-01T00:00:00Z", {
							source: "edgar",
							job: "financial-scraper",
						}),
					])
				),
		}).get();
		expect(alert.labels).toEqual({ source: "edgar" });
	});

	it("throws when Alertmanager fails: never an empty list", async () => {
		const down = createAlertmanagerAlerts({
			url: "http://am",
			texts: {},
			fetchFn: async () => new Response("", { status: 503 }),
		});
		await expect(down.get()).rejects.toThrow("503");
	});
});

describe("loki logs", () => {
	it("queries a bounded window of the service and masks sensitive keys", async () => {
		const fetchFn = jest.fn<typeof fetch>(
			async () =>
				new Response(
					JSON.stringify({
						data: {
							result: [
								{
									values: [
										["2", JSON.stringify({ msg: "b", apiKey: "k" })],
										["1", "plain"],
									],
								},
							],
						},
					})
				)
		);
		const lines = await createLokiLogs({
			url: "http://l:3100",
			fetchFn,
		}).around("api-gateway", "2026-01-01T00:00:00Z");
		expect(lines).toContain('{"msg":"b","apiKey":"[REDACTED]"}');
		const url = String(fetchFn.mock.calls[0][0]);
		expect(url).toContain("limit=25");
		expect(decodeURIComponent(url)).toContain('{job="api-gateway"}');
	});

	it("reads lines on both sides of the alert start", async () => {
		const fetchFn = jest.fn<typeof fetch>(async (input) => {
			const backward =
				new URL(String(input)).searchParams.get("direction") === "backward";
			return new Response(
				JSON.stringify({
					data: {
						result: [
							{
								values: [[backward ? "1" : "2", backward ? "before" : "after"]],
							},
						],
					},
				})
			);
		});
		const lines = await createLokiLogs({ url: "http://l", fetchFn }).around(
			"x",
			"2026-01-01T00:00:00Z"
		);
		expect(lines).toEqual(["before", "after"]);
	});

	it("throws when Loki fails", async () => {
		await expect(
			createLokiLogs({
				url: "http://l",
				fetchFn: async () => new Response("", { status: 500 }),
			}).around("x", "2026-01-01T00:00:00Z")
		).rejects.toThrow("500");
	});
});

describe("prometheus history", () => {
	const NOW = 10_000_000;
	const series = (name: string, times: number[]) => ({
		metric: {
			alertname: name,
			alertstate: "firing",
			instance: "a",
			job: "api-gateway",
			severity: "warning",
		},
		values: times.map((t) => [t, "1"]),
	});
	const history = (result: unknown[], status = 200) =>
		createPrometheusHistory({
			url: "http://p:9090",
			texts: { Gone: { titre: "T", explication: "E", solution: "S" } },
			now: () => NOW * 1000,
			fetchFn: async (input) =>
				new Response(
					JSON.stringify({
						data: {
							result: String(input).includes("query_range")
								? result
								: [{ value: [0, `${NOW - 3600}`] }],
						},
					}),
					{ status }
				),
		}).get();

	it("splits a series at gaps, drops the alert still firing, bounds since by the stored data", async () => {
		const out = await history([
			series("Gone", [1000, 1060, 1120, 5000, 5060]),
			series("Live", [NOW - 120, NOW - 60, NOW]),
		]);
		expect(out.alerts.map((a) => [a.name, a.startsAt, a.endsAt])).toEqual([
			["Gone", "1970-01-01T01:23:20.000Z", "1970-01-01T01:24:20.000Z"],
			["Gone", "1970-01-01T00:16:40.000Z", "1970-01-01T00:18:40.000Z"],
		]);
		expect(out.alerts[0].text?.titre).toBe("T");
		expect(out.alerts[0].labels).toEqual({ instance: "a" });
		expect(out.since).toBe(new Date((NOW - 3600) * 1000).toISOString());
	});

	it("throws when Prometheus fails: never an empty list", async () => {
		await expect(history([], 500)).rejects.toThrow("500");
	});
});
