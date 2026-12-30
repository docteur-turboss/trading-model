/** `METHOD /v<major>/...` string literals of the admin interface: its gateway calls (ADR-0100). */
const CALL = /["'`]((?:GET|POST|PUT|PATCH|DELETE) \/v[1-9]\d*\/[^"'`\s]*)["'`]/g;

/** Errors for every call of `sources` ({ file: text }) that PUBLIC_ROUTES (a Set of entries) does not list. */
export function unknownAdminCalls(sources, publicRoutes) {
	return Object.entries(sources).flatMap(([file, text]) =>
		[...text.matchAll(CALL)].filter(([, call]) => !publicRoutes.has(call)).map(([, call]) => `${file}: calls "${call}", which is not in PUBLIC_ROUTES`)
	);
}
