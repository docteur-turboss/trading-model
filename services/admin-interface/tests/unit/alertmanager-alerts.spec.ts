import { describe, expect, it, jest } from "@jest/globals";
import { createAlertmanagerAlerts } from "../../src/adapters/outbound/alertmanager-alerts";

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
			fetchFn,
		}).get();
		expect(alerts.map((a) => a.name)).toEqual(["Crit", "Old", "Late"]);
		const [url, init] = fetchFn.mock.calls[0];
		expect(String(url)).toContain("http://am:9093/api/v2/alerts?active=true");
		expect(init?.method).toBeUndefined();
	});

	it("throws when Alertmanager fails: never an empty list", async () => {
		const down = createAlertmanagerAlerts({
			url: "http://am",
			fetchFn: async () => new Response("", { status: 503 }),
		});
		await expect(down.get()).rejects.toThrow("503");
	});
});
