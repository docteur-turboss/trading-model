import { lookup } from "node:dns/promises";
import { HTTP_STATUS } from "@trading-model/contracts/http-status";
import { withTimeout } from "@trading-model/contracts/retry";
import type { ResolvedEndpoint } from "@trading-model/contracts/wire/service-resolver.types";
import {
	DurationMs,
	IPAddress,
	isAllowedProxyIP,
	Port,
	parseCIDRList,
	type ServiceId,
} from "@trading-model/primitives/primitives";
import { catchSync } from "@trading-model/runtime-http/catch-error";
import { logger } from "@trading-model/runtime-http/logger";
import { sendResponse } from "@trading-model/runtime-http/response-exception";
import { normalizeServiceName } from "@trading-model/runtime-http/spiffe";
import type { Request } from "express";
import { Router } from "express";
import {
	proxyAndCache,
	tryServeFromCache,
} from "../../application/proxy-dispatcher";
import { ResponseCache } from "../../infrastructure/cache";
import type { Env } from "../../infrastructure/config/env";
import {
	CACHE_LOOKUPS_TOTAL,
	metricsHandler,
	PROXY_REQUEST_DURATION_SECONDS,
	SERVICE_ERRORS_TOTAL,
} from "../../infrastructure/config/metrics";
import { hasScope, requiredScope } from "../../shared/api-keys";
import { parseRequestPath } from "../../shared/path-parser";
import { matchPublicRoute } from "../../shared/public-routes";
import { forwardRequest } from "../outbound/proxy-handler";
import { authOf, createAuthMiddleware } from "./auth";
import { createAuthFailureLimiter, createRateLimiter } from "./rate-limiter";

/** Every service listens on HTTPS port 3000 behind its DNS name. */
const SERVICE_PORT = Port.of(3000);

/** Resolutions reused 2 s: short, so a service that moves is followed. */
const lookups = new Map<string, ReturnType<typeof lookup>>();

/**
 * The service's DNS name (K8s Service, compose service) resolved to an IP, so
 * it can be checked against ALLOWED_PROXY_CIDRS; no registry (ADR-0072).
 */
async function _resolve(
	serviceName: ServiceId
): Promise<ResolvedEndpoint | null> {
	// biome-ignore lint/plugin: an unresolvable name is answered 503, not thrown
	try {
		const name = String(normalizeServiceName(serviceName));
		let pending = lookups.get(name);
		if (!pending) {
			pending = lookup(name, { family: 4 });
			lookups.set(name, pending);
			pending.then(
				() => setTimeout(() => lookups.delete(name), 2000).unref(),
				() => lookups.delete(name) // a failure is not reused
			);
		}
		// Only the wait is bounded: the entry stays, so a slow name never takes a
		// second libuv thread.
		const { address } = await withTimeout(pending, DurationMs.of(2000));
		return { host: IPAddress.of(address), port: SERVICE_PORT };
	} catch {
		return null;
	}
}

/** The query string ("" or "?a=1"): `req.path`, which routes are matched on, leaves it out. */
function _search(req: Request): string {
	const url = req.originalUrl ?? req.url;
	const index = url.indexOf("?");
	return index === -1 ? "" : url.slice(index);
}

/** Logs, counts and answers one of the router's 503s. */
function _unavailable(
	serviceName: ServiceId,
	level: "warn" | "error",
	message: string,
	context?: Record<string, unknown>,
	error = "Service unavailable"
) {
	logger[level](message, context ? { context } : undefined);
	SERVICE_ERRORS_TOTAL.inc({ service: serviceName });
	return sendResponse({ error }, HTTP_STATUS.SERVICE_UNAVAILABLE);
}

const createCatchAllRoute = (env: Env) => {
	const cache = new ResponseCache(DurationMs.of(env.CACHE_TTL_MS));
	const allowedProxyRanges = parseCIDRList(env.ALLOWED_PROXY_CIDRS);
	return catchSync(async (req, res) => {
		const parsed = parseRequestPath(req);
		if (!parsed) {
			return sendResponse(
				{
					error: "Invalid route format. Expected /v{version}/{serviceName}/**",
				},
				HTTP_STATUS.BAD_REQUEST
			);
		}
		if (!parsed.valid) {
			return sendResponse(
				{ error: "Invalid version number" },
				HTTP_STATUS.BAD_REQUEST
			);
		}

		const { majorVersion, serviceName, path } = parsed;

		const pattern = matchPublicRoute(
			req.method,
			majorVersion,
			serviceName,
			path
		);
		if (!pattern) {
			return sendResponse({ error: "Route not found" }, HTTP_STATUS.NOT_FOUND);
		}

		res.locals.routeLabel = pattern;

		const scope = requiredScope(req.method, pattern);
		if (!hasScope(authOf(req).apiKeyScopes, scope)) {
			return sendResponse(
				{ error: "Forbidden", reason: `API key lacks the ${scope} scope` },
				HTTP_STATUS.FORBIDDEN
			);
		}

		// Forwarded with the path and keyed in the cache: another query is another answer.
		// Read before the DNS lookup: a cached answer needs no resolution.
		const search = _search(req);
		const cacheKey = `${req.method}:${req.path}${search}`;
		const cached = tryServeFromCache(req.method, cacheKey, cache, (result) =>
			CACHE_LOOKUPS_TOTAL.inc({ result })
		);
		if (cached) {
			return cached;
		}

		const target = await _resolve(serviceName);
		if (!target) {
			return _unavailable(
				serviceName,
				"warn",
				"Service name does not resolve",
				{
					serviceName,
					majorVersion,
				}
			);
		}

		if (allowedProxyRanges.length === 0 && env.NODE_ENV === "production") {
			return _unavailable(
				serviceName,
				"error",
				"Proxy target IP validation disabled — ALLOWED_PROXY_CIDRS is empty in production",
				undefined,
				"Service unavailable — server misconfiguration"
			);
		}

		if (
			allowedProxyRanges.length > 0 &&
			!isAllowedProxyIP(target.host, allowedProxyRanges)
		) {
			return _unavailable(
				serviceName,
				"warn",
				"Proxy target IP not in allowed range",
				{ serviceName, host: target.host }
			);
		}

		const response = await proxyAndCache(
			req,
			target,
			{
				serviceName,
				majorVersion,
				cacheKey,
				path: `/v${majorVersion}${path}${search}`,
			},
			{
				forward: (opts) => forwardRequest(opts, env),
				cache: cache,
				observeDuration: (labels, seconds) =>
					PROXY_REQUEST_DURATION_SECONDS.observe(labels, seconds),
			}
		);
		if (response.status >= HTTP_STATUS.SERVICE_UNAVAILABLE) {
			SERVICE_ERRORS_TOTAL.inc({ service: serviceName });
		}
		return response;
	});
};

export function createRouter(env: Env): Router {
	const router = Router();
	router.get("/metrics", metricsHandler);
	router.use(createAuthFailureLimiter(env));
	router.use(createAuthMiddleware(env));
	router.use(createRateLimiter(env));
	router.use(createCatchAllRoute(env));
	return router;
}
