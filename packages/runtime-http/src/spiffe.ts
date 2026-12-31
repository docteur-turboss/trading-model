import { ServiceId } from "@trading-model/primitives/primitives";

/**
 * SPIFFE workload identity (ADR-0011): the platform's trust domain and its
 * canonical service identities. Only this shape from our trust domain is
 * accepted as a caller identity (no CN fallback):
 *
 *   spiffe://<TRUST_DOMAIN>/ns/<namespace>/sa/<service>
 */

export const TRUST_DOMAIN = "trading-model.local" as const;

const SPIFFE_URI_SCHEME = "spiffe://";

/** Canonical, SPIFFE-issued service identities (last SPIFFE path segment). */
export const PLATFORM_SERVICES = [
	"admin-interface",
	"api-gateway",
	"audit-logger",
	"decision-consumer",
	"edge-proxy",
	"financial-scraper",
	"model-evaluator",
	"risk-execution",
	"trader-trainer",
] as const;

/** Unknown names pass through unchanged. */
export function normalizeServiceName(service: string | ServiceId): ServiceId {
	return ServiceId.of(String(service));
}

interface ParsedSpiffeId {
	trustDomain: string;
	/** Set when the ID follows /ns/<namespace>/sa/<service>. */
	namespace?: string;
	/** Last path segment. */
	serviceName: ServiceId;
}

/** Components of a SPIFFE ID of any path shape; null when it is not one. */
export function parseSpiffeId(identity: string): ParsedSpiffeId | null {
	if (typeof identity !== "string" || !identity.startsWith(SPIFFE_URI_SCHEME)) {
		return null;
	}
	const [trustDomain, ...path] = identity
		.slice(SPIFFE_URI_SCHEME.length)
		.split("/")
		.filter((segment) => segment.length > 0);
	if (trustDomain === undefined) {
		return null;
	}
	const parsed: ParsedSpiffeId = {
		trustDomain,
		serviceName: normalizeServiceName(path[path.length - 1] ?? ""),
	};
	if (path.length === 4 && path[0] === "ns" && path[2] === "sa") {
		parsed.namespace = path[1];
	}
	return parsed;
}

/**
 * Maps a peer certificate identity (a SPIFFE ID, alone or inside a SAN list
 * such as `DNS:x, URI:spiffe://...`) to its canonical {@link ServiceId}.
 * Only `spiffe://<TRUST_DOMAIN>/ns/<namespace>/sa/<service>` is accepted, in
 * `namespace` when given; anything else (other trust domain or path, no SPIFFE
 * ID, CN, `client:*`) gives null.
 */
export function extractCanonicalServiceName(
	clientIdentity: string,
	namespace?: string
): ServiceId | null {
	const spiffeId = parseSpiffeId(clientIdentity)
		? clientIdentity
		: clientIdentity.match(/spiffe:\/\/[^\s,]+/)?.[0];
	const parsed = spiffeId ? parseSpiffeId(spiffeId) : null;
	if (
		!parsed ||
		parsed.trustDomain !== TRUST_DOMAIN ||
		parsed.namespace === undefined ||
		(namespace !== undefined && parsed.namespace !== namespace)
	) {
		return null;
	}
	return parsed.serviceName;
}
