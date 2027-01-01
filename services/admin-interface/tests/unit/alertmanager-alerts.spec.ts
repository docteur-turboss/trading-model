import { join } from "node:path";
import { describe, expect, it, jest } from "@jest/globals";
import {
	createAlertmanagerAlerts,
	loadAlertTexts,
} from "../../src/adapters/outbound/alertmanager-alerts";
import { createLokiLogs } from "../../src/adapters/outbound/loki-logs";

const am = (alertname: string, severity: string, startsAt: string) => ({
	labels: { alertname, severity },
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
		expect(known.text?.solution).toContain("runbook-service-down.md");
		expect(unknown.text).toBeNull();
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
