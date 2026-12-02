import { extractCanonicalServiceName } from "@trading-model/common/utils/spiffe";
import type { ServiceId } from "@trading-model/primitives/primitives";
import type { Request } from "express";
import { DEFAULT_ACL } from "./acl-config";
import { catchSync } from "./catch-error";
import { mtlsDenialsTotal } from "./outbound-metrics";
import { ResponseException } from "./response-exception";

export { DEFAULT_ACL } from "./acl-config";

/** Identities allowed to read every service's metrics, and nothing else. */
const METRICS_SCRAPERS: readonly string[] = ["prometheus"];
const METRICS_PATH = "/metrics";

/**
 * Prometheus scrapes `GET /metrics` on every service with its own SVID: it is
 * not a caller of their APIs, so it gets this route only, not an ACL entry.
 * A service also reads its own metrics (the canary gate of deploy-k8s.sh
 * curls them from inside the canary pod, with the pod's SVID).
 */
function isMetricsScrape(
	req: Request,
	callerName: ServiceId,
	targetService: ServiceId
): boolean {
	return (
		req.method === "GET" &&
		req.path === METRICS_PATH &&
		(METRICS_SCRAPERS.includes(String(callerName)) ||
			String(callerName) === String(targetService))
	);
}

function forbidden(code: string, reason: string): never {
	mtlsDenialsTotal.inc({ reason: code });
	throw ResponseException({ error: "Forbidden", reason }).forbidden();
}

/** Canonical service name of the caller identified by MTLSAuthMiddleware. */
function resolveCallerName(req: Request): ServiceId {
	if (!req.clientIdentity) {
		mtlsDenialsTotal.inc({ reason: "unauthenticated" });
		throw ResponseException({ error: "Unauthenticated" }).unauthorized();
	}
	return (
		extractCanonicalServiceName(req.clientIdentity) ??
		forbidden("caller_unresolved", "Could not resolve caller identity")
	);
}

/**
 * Authorization middleware for mTLS-based service-to-service calls: the
 * caller (`req.clientIdentity`) must be listed in `DEFAULT_ACL` for the
 * target service.
 */
export function MTLSAuthorizationMiddleware(targetService: ServiceId) {
	const acl: Record<string, readonly ServiceId[] | undefined> = DEFAULT_ACL;
	return catchSync((req: Request, _res, next) => {
		const callerName = resolveCallerName(req);
		if (!isMetricsScrape(req, callerName, targetService)) {
			const allowed =
				acl[targetService] ??
				forbidden(
					"no_policy",
					`No authorization policy for "${targetService}"`
				);
			if (!allowed.includes(callerName)) {
				forbidden(
					"caller_not_allowed",
					`"${callerName}" is not authorized to access "${targetService}"`
				);
			}
		}
		next();
	});
}
