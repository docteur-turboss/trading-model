import { HTTP_STATUS } from "@trading-model/contracts/http-status";
import { catchSync } from "@trading-model/runtime-http/catch-error";
import { sendResponse } from "@trading-model/runtime-http/response-exception";
import type { Request } from "express";
import { Router } from "express";
import { proxy } from "../../application/proxy-dispatcher";
import {
	metricsHandler,
	PROXY_REQUEST_DURATION_SECONDS,
	SERVICE_ERRORS_TOTAL,
} from "../../config/metrics";
import type { GatewaySettings as Env } from "../../domain/ports/gateway.port";
import { requiredScope } from "../../shared/api-keys";
import { parseRequestPath } from "../../shared/path-parser";
import { matchPublicRoute } from "../../shared/public-routes";
import { forwardRequest } from "../outbound/proxy-handler";
import { authOf, createAuthMiddleware } from "./auth";
import { createAuthFailureLimiter, createRateLimiter } from "./rate-limiter";

/** The query string ("" or "?a=1"): `req.path`, which routes are matched on, leaves it out. */
function _search(req: Request): string {
	const url = req.originalUrl ?? req.url;
	const index = url.indexOf("?");
	return index === -1 ? "" : url.slice(index);
}

const createCatchAllRoute = (env: Env) => {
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
		if (!authOf(req).apiKeyScopes.includes(scope)) {
			return sendResponse(
				{ error: "Forbidden", reason: `API key lacks the ${scope} scope` },
				HTTP_STATUS.FORBIDDEN
			);
		}

		// Forwarded with the path: another query is another answer.
		const search = _search(req);
		const response = await proxy(
			req,
			{
				serviceName,
				majorVersion,
				path: `/v${majorVersion}${path}${search}`,
			},
			{
				forward: (opts) => forwardRequest(opts, env),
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
