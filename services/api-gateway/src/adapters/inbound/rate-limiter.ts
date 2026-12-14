import type { Request } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";

import type { GatewaySettings as Env } from "../../domain/ports/gateway.port";
import { forwardedAddress } from "../../shared/anonymize-ip";
import { hasValidKey, parseKeys } from "./auth";

/**
 * External traffic reaches the gateway through the edge proxy, so every
 * client shares the proxy's address: limit per API client (identity set by
 * AUTH_MIDDLEWARE, which runs first) and fall back to the address.
 */
function clientKey(req: Request): string {
	const identity = (req as Request & { clientIdentity?: string })
		.clientIdentity;
	return identity || ipKeyGenerator(req.ip ?? "");
}

const limiterOptions = (
	env: Pick<Env, "RATE_LIMIT_WINDOW_MS" | "RATE_LIMIT_MAX">
) => ({
	windowMs: env.RATE_LIMIT_WINDOW_MS,
	max: env.RATE_LIMIT_MAX,
	standardHeaders: true as const,
	legacyHeaders: false as const,
	message: {
		error: "Too many requests",
		retryAfter: Math.ceil(env.RATE_LIMIT_WINDOW_MS / 1000),
	},
});

/**
 * Limits requests without a valid key per client address (429 once over the
 * limit). A valid key is neither counted nor blocked: one /24 is shared.
 */
export function createAuthFailureLimiter(
	env: Pick<Env, "RATE_LIMIT_WINDOW_MS" | "RATE_LIMIT_MAX" | "AUTH_TOKENS">
) {
	const keys = parseKeys(env.AUTH_TOKENS);
	return rateLimit({
		...limiterOptions(env),
		keyGenerator: (req) =>
			ipKeyGenerator(forwardedAddress(req.headers) || req.ip || ""),
		skip: (req) => hasValidKey(req, keys),
	});
}

// In-memory store: counts per pod, so the effective limit is max x replicas (ADR-0047).
export const createRateLimiter = (
	env: Pick<Env, "RATE_LIMIT_WINDOW_MS" | "RATE_LIMIT_MAX">
) => rateLimit({ ...limiterOptions(env), keyGenerator: clientKey });
