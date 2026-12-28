/**
 * Scopes of an API key (ADR-0059): `read` for the GET routes of
 * `PUBLIC_ROUTES`, `audit:read` for the audit trail, `risk:admin` to engage the
 * risk-execution kill switch or reduce a position, `risk:rearm` to re-arm it.
 */
const API_SCOPES = ["read", "audit:read", "risk:admin", "risk:rearm"] as const;
export type ApiScope = (typeof API_SCOPES)[number];

/** A key of `AUTH_TOKENS`. Only `name` leaves the gateway, never `secret`. */
export interface ApiKey {
	name: string;
	scopes: readonly ApiScope[];
	secret: string;
	/** Epoch ms from which the key is refused; absent = never expires. */
	expiresAt?: number;
}

const DAY_MS = 86_400_000;
const NAME = /^(op-[0-9]{2,4}|svc-[a-z0-9-]{1,32})$/;

const isScope = (scope: string): scope is ApiScope =>
	(API_SCOPES as readonly string[]).includes(scope);

/**
 * Parses one entry of `AUTH_TOKENS`: `name:scope1+scope2[:AAAA-MM-JJ]:secret` (optional UTC expiry day), the secret
 * after the last `:` (a scope may hold one too). Returns the reason when the entry is invalid; the reason never quotes the
 * secret.
 */
export function parseApiKey(entry: string): ApiKey | { error: string } {
	if (!entry.includes(":")) {
		return { error: "entry must be name:scopes:secret (bare secret refused)" };
	}
	const first = entry.indexOf(":");
	const last = entry.lastIndexOf(":");
	const name = entry.slice(0, first);
	const secret = entry.slice(last + 1);
	// Optional `:AAAA-MM-JJ` before the secret; no scope starts with a digit.
	const dated = /^(.*):(\d[^:]*)$/.exec(entry.slice(0, last));
	const date = dated?.[2];
	const scopes =
		first === last
			? []
			: (dated?.[1] ?? entry.slice(0, last)).slice(first + 1).split("+");
	// A key is valid through its whole expiry day.
	const expiresAt =
		date === undefined ? undefined : Date.parse(`${date}T00:00:00Z`) + DAY_MS;
	if (
		date !== undefined &&
		!(/^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(expiresAt))
	) {
		return {
			error: `key "${name}": expiry must be a valid AAAA-MM-JJ date (UTC)`,
		};
	}
	if (!NAME.test(name)) {
		return {
			error: "key name must match op-[0-9]{2,4} or svc-[a-z0-9-]{1,32}",
		};
	}
	if (scopes.length === 0 || !scopes.every(isScope)) {
		return {
			error: `key "${name}": scopes must be among ${API_SCOPES.join(", ")}, joined by +`,
		};
	}
	if (!secret) {
		return { error: `key "${name}": empty secret` };
	}
	return expiresAt === undefined
		? { name, scopes, secret }
		: { name, scopes, secret, expiresAt };
}

/** Scope a public route (`PUBLIC_ROUTES` pattern path) needs: `audit:read` for the audit trail, `risk:rearm` for the re-arm, `risk:admin` for the other writes, `read` otherwise. */
export function requiredScope(method: string, path: string): ApiScope {
	if (path.includes("/audit-logger/")) {
		return "audit:read";
	}
	if (path.endsWith("/rearm")) {
		return "risk:rearm";
	}
	return method === "GET" ? "read" : "risk:admin";
}
