import { HTTP_STATUS } from "@trading-model/contracts/http-status";
import type { ServiceId } from "@trading-model/primitives/primitives";
import type { Request } from "express";
import { DEFAULT_ACL } from "./acl-config";
import { catchSync } from "./catch-error";
import { deny } from "./mtls-auth";
import { extractCanonicalServiceName } from "./spiffe";

/** Identities allowed to read every service's metrics, and nothing else. */
const METRICS_SCRAPERS: readonly string[] = ["prometheus"];
const METRICS_PATH = "/metrics";

/**
 * Prometheus scrapes `GET /metrics` on every service with its own SVID: it is
 * not a caller of their APIs, so it gets this route only, not an ACL entry.
 * A service also reads its own metrics (verify-market-data of release.sh
 * reads them from inside the collector pod, with the pod's SVID).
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
	deny(code, HTTP_STATUS.FORBIDDEN, { error: "Forbidden", reason });
}

/** Canonical service name of the caller identified by MTLSAuthMiddleware. */
function resolveCallerName(req: Request): ServiceId {
	if (!req.clientIdentity) {
		deny("unauthenticated", HTTP_STATUS.UNAUTHORIZED, {
			error: "Unauthenticated",
		});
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
