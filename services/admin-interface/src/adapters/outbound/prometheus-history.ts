import { type AlertText, touchedLabels } from "./alertmanager-alerts";

const TIMEOUT_MS = 5000;
const STEP_S = 60;
const WINDOW_S = 7 * 86_400;

interface EndedAlert {
	service: string;
	labels: Record<string, string>;
	name: string;
	severity: string;
	summary: string;
	startsAt: string;
	endsAt: string;
	/** Null for an alert the texts file does not know. */
	text: AlertText | null;
}

interface AlertHistory {
	/** Oldest instant the history covers: the window start, or the first sample Prometheus still holds. */
	since: string;
	alerts: EndedAlert[];
}

interface Series {
	metric: Record<string, string>;
	values: [number, string][];
}

/**
 * Alerts that are over, rebuilt from `ALERTS{alertstate="firing"}` over 7 days (Prometheus,
 * GET only, no state kept here). Prometheus does not know the Alertmanager fingerprint: an alert
 * is its labels plus its start, to the minute. A series gap of more than one step ends an alert;
 * one still sampled in the last two steps is still firing and left to Alertmanager. Throws when
 * Prometheus does not answer: never an empty list.
 */
export function createPrometheusHistory(opts: {
	url: string;
	texts: Record<string, AlertText>;
	fetchFn?: typeof fetch;
	now?: () => number;
}): { get(): Promise<AlertHistory> } {
	const { url, texts, fetchFn = fetch, now = Date.now } = opts;
	const query = async <Result>(
		path: string,
		params: Record<string, string>
	) => {
		const res = await fetchFn(
			`${url}/api/v1/${path}?${new URLSearchParams(params)}`,
			{
				signal: AbortSignal.timeout(TIMEOUT_MS),
			}
		);
		if (!res.ok) {
			throw new Error(`Prometheus answered ${res.status}`);
		}
		return ((await res.json()) as { data: { result: Result } }).data.result;
	};
	return {
		async get() {
			const end = Math.floor(now() / 1000);
			const [firing, oldest] = await Promise.all([
				query<Series[]>("query_range", {
					query: 'ALERTS{alertstate="firing",alertname!="Watchdog"}',
					start: `${end - WINDOW_S}`,
					end: `${end}`,
					step: `${STEP_S}`,
				}),
				query<{ value: [number, string] }[]>("query", {
					query: "prometheus_tsdb_lowest_timestamp_seconds",
				}),
			]);
			const stored = Number(oldest[0]?.value[1]) || 0;
			const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
			const alerts: EndedAlert[] = [];
			for (const { metric, values } of firing) {
				let from = values[0]?.[0];
				values.forEach(([at], index) => {
					const next = values[index + 1]?.[0];
					if (next !== undefined && next - at <= STEP_S) {
						return;
					}
					if (next !== undefined || at < end - 2 * STEP_S) {
						alerts.push({
							service: metric.job ?? "",
							labels: touchedLabels(metric),
							name: metric.alertname ?? "",
							severity: metric.severity ?? "",
							summary: "",
							startsAt: iso(from),
							endsAt: iso(at),
							text: texts[metric.alertname ?? ""] ?? null,
						});
					}
					from = next;
				});
			}
			return {
				since: iso(Math.max(end - WINDOW_S, stored)),
				alerts: alerts.sort((first, second) =>
					second.endsAt.localeCompare(first.endsAt)
				),
			};
		},
	};
}
