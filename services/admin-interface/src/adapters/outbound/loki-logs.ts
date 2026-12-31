import { safeStringify } from "@trading-model/runtime-http/sensitive-data-sanitizer";

const TIMEOUT_MS = 5000;
const WINDOW_MS = 5 * 60_000;
const MAX_LINES = 50;

/**
 * Log lines of one service around a time, read from Loki (GET only). The query is built here from
 * a service name taken from Alertmanager: nothing from the browser reaches Loki. Lines are masked
 * with the log sanitizer (sensitive keys). Throws when Loki does not answer.
 */
export function createLokiLogs(opts: { url: string; fetchFn?: typeof fetch }): {
	around(service: string, at: string): Promise<string[]>;
} {
	const { url, fetchFn = fetch } = opts;
	return {
		async around(service, at) {
			const centre = Date.parse(at);
			if (Number.isNaN(centre)) {
				throw new Error(`Invalid alert start: ${at}`);
			}
			// Half the lines before the start (newest first), half after: centred on it.
			const read = async (start: number, end: number, direction: string) => {
				const params = new URLSearchParams({
					query: `{job=${JSON.stringify(service)}}`,
					start: `${start * 1e6}`,
					end: `${end * 1e6}`,
					limit: `${MAX_LINES / 2}`,
					direction,
				});
				const res = await fetchFn(`${url}/loki/api/v1/query_range?${params}`, {
					signal: AbortSignal.timeout(TIMEOUT_MS),
				});
				if (!res.ok) {
					throw new Error(`Loki answered ${res.status}`);
				}
				const body = (await res.json()) as {
					data: { result: { values: [string, string][] }[] };
				};
				return body.data.result.flatMap((stream) => stream.values);
			};
			const [before, after] = await Promise.all([
				read(centre - WINDOW_MS, centre, "backward"),
				read(centre, centre + WINDOW_MS, "forward"),
			]);
			return [...before, ...after]
				.sort((first, second) =>
					BigInt(first[0]) < BigInt(second[0]) ? -1 : 1
				)
				.map(([, line]) => mask(line));
		},
	};
}

function mask(line: string): string {
	let parsed: unknown = line;
	// biome-ignore lint/plugin: a non-JSON log line is legitimate input, kept as text
	try {
		parsed = JSON.parse(line);
	} catch {
		// Plain text line: sanitized as a string below.
	}
	const masked = safeStringify(parsed);
	return typeof parsed === "string" ? (JSON.parse(masked) as string) : masked;
}
