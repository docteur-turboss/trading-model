import { readFileSync } from "node:fs";
import { parse } from "yaml";

const SEVERITY_RANK: Record<string, number> = { critical: 0, warning: 1 };
const TIMEOUT_MS = 5000;

/**
 * Plain-French title, explanation and solution of one alert (`deploy/k8s/infra/config/alert-texts.yml`).
 * `solution` is a list of steps with the runbook in `procedure`, or the legacy text that names its runbook in parentheses.
 */
export interface AlertText {
	titre: string;
	explication: string;
	solution: string | string[];
	procedure?: string;
}

/** Reads the alert texts file; throws when it is missing or malformed: never texts silently absent. */
export function loadAlertTexts(path: string): Record<string, AlertText> {
	return parse(readFileSync(path, "utf8")) as Record<string, AlertText>;
}

const NOT_TOUCHED = new Set([
	"alertname",
	"severity",
	"job",
	"alertstate",
	"__name__",
]);

/** Labels that say what an alert touches (`source`, `instance`...), sorted: two alerts of one name on two targets differ by them. */
export function touchedLabels(
	labels: Record<string, string>
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(labels)
			.filter(([key]) => !NOT_TOUCHED.has(key))
			.sort(([first], [second]) => first.localeCompare(second))
	);
}

export interface Alert {
	fingerprint: string;
	/** `job` label of the alert (the Loki `job` of the service); empty when the alert has none. */
	service: string;
	/** What the alert touches besides its service, see `touchedLabels`. */
	labels: Record<string, string>;
	name: string;
	severity: string;
	summary: string;
	startsAt: string;
	/** Null for an alert the texts file does not know. */
	text: AlertText | null;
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
	texts: Record<string, AlertText>;
	fetchFn?: typeof fetch;
}): { get(): Promise<Alert[]> } {
	const { url, texts, fetchFn = fetch } = opts;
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
					labels: touchedLabels(alert.labels),
					name: alert.labels.alertname ?? "",
					severity: alert.labels.severity ?? "",
					summary: alert.annotations.summary ?? "",
					startsAt: alert.startsAt,
					text: texts[alert.labels.alertname ?? ""] ?? null,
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
