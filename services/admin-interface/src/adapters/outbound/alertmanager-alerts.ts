const SEVERITY_RANK: Record<string, number> = { critical: 0, warning: 1 };
const TIMEOUT_MS = 5000;

export interface Alert {
	fingerprint: string;
	/** `job` label of the alert (the Loki `job` of the service); empty when the alert has none. */
	service: string;
	name: string;
	severity: string;
	summary: string;
	startsAt: string;
}

interface AlertmanagerAlert {
	fingerprint: string;
	labels: Record<string, string>;
	annotations: Record<string, string>;
	startsAt: string;
}

/**
 * Firing alerts of Alertmanager (GET only, never a silence), `Watchdog` excluded, most severe
 * first then oldest first. Throws when Alertmanager does not answer: never an empty list instead.
 */
export function createAlertmanagerAlerts(opts: {
	url: string;
	fetchFn?: typeof fetch;
}): { get(): Promise<Alert[]> } {
	const { url, fetchFn = fetch } = opts;
	return {
		async get() {
			const res = await fetchFn(
				`${url}/api/v2/alerts?active=true&silenced=false&inhibited=false&unprocessed=false`,
				{ signal: AbortSignal.timeout(TIMEOUT_MS) }
			);
			if (!res.ok) {
				throw new Error(`Alertmanager answered ${res.status}`);
			}
			return ((await res.json()) as AlertmanagerAlert[])
				.filter((alert) => alert.labels.alertname !== "Watchdog")
				.map((alert) => ({
					fingerprint: alert.fingerprint,
					service: alert.labels.job ?? "",
					name: alert.labels.alertname ?? "",
					severity: alert.labels.severity ?? "",
					summary: alert.annotations.summary ?? "",
					startsAt: alert.startsAt,
				}))
				.sort(
					(first, second) =>
						(SEVERITY_RANK[first.severity] ?? 2) -
							(SEVERITY_RANK[second.severity] ?? 2) ||
						Date.parse(first.startsAt) - Date.parse(second.startsAt)
				);
		},
	};
}
