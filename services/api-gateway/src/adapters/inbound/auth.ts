import { createHash, timingSafeEqual } from "node:crypto";
import {
	HTTP_STATUS,
	type HttpStatusCode,
} from "@trading-model/contracts/http-status";
import { parseCommaSeparated } from "@trading-model/primitives/comma-separated";
import { ClientIdentity } from "@trading-model/primitives/primitives";
import { catchSync } from "@trading-model/runtime-http/catch-error";
import { sendResponse } from "@trading-model/runtime-http/response-exception";
import type { Request, RequestHandler } from "express";
import { AUTH_FAILURES_TOTAL } from "../../config/metrics";
import type { GatewaySettings as Env } from "../../domain/ports/gateway.port";
import { type ApiKey, type ApiScope, parseApiKey } from "../../shared/api-keys";

/** What the auth middleware sets on an authenticated request. */
export interface AuthenticatedRequest {
	clientIdentity: ClientIdentity;
	/** Name of the API key (ADR-0059); the middleware answers 503 when no key is configured. */
	apiKeyName: string | null;
	apiKeyScopes: readonly ApiScope[];
}

const sha256 = (value: string): Buffer =>
	createHash("sha256").update(value).digest();

/** A key with the sha256 of its secret. */
type HashedKey = ApiKey & { digest: Buffer };

/** The valid keys of AUTH_TOKENS, each with the digest of its secret. */
export function parseKeys(authTokens: string): HashedKey[] {
	return (
		parseCommaSeparated(authTokens)
			.map(parseApiKey)
			// The env schema refuses a malformed entry at startup: none is left here.
			.filter((key): key is ApiKey => "secret" in key)
			.map((key) => ({ ...key, digest: sha256(key.secret) }))
	);
}

/** Fixed-length digests compared in constant time; no early exit on a match. */
function findKey(digest: Buffer, keys: HashedKey[]): ApiKey | undefined {
	let found: ApiKey | undefined;
	for (const key of keys) {
		if (
			timingSafeEqual(digest, key.digest) &&
			!found &&
			(key.expiresAt === undefined || Date.now() < key.expiresAt)
		) {
			found = key;
		}
	}
	return found;
}

/** The scopes and key name the auth middleware set on the request. */
export function authOf(req: Request): AuthenticatedRequest {
	// as unknown as: Express request widened after the auth middleware set its fields
	return req as unknown as AuthenticatedRequest;
}

/** The token of `x-api-key`, else of `authorization`. */
function presentedToken(req: Request): string | undefined {
	const raw = req.headers["x-api-key"] ?? req.headers.authorization;
	// Accept both `<token>` and `Bearer <token>` (scheme is case-insensitive).
	return typeof raw === "string" ? raw.replace(/^Bearer\s+/i, "") : undefined;
}

/** Whether the request carries a key of AUTH_TOKENS (constant-time comparison). */
export function hasValidKey(req: Request, keys: HashedKey[]): boolean {
	const token = presentedToken(req);
	return token !== undefined && findKey(sha256(token), keys) !== undefined;
}

function refuse(error: string, status: HttpStatusCode) {
	AUTH_FAILURES_TOTAL.inc();
	return sendResponse({ error }, status);
}

export function createAuthMiddleware(
	env: Pick<Env, "AUTH_TOKENS">
): RequestHandler {
	const validKeys = parseKeys(env.AUTH_TOKENS);
	return catchSync((req, res, next) => {
		const token = presentedToken(req);

		if (!token) {
			return refuse("Missing authentication token", HTTP_STATUS.UNAUTHORIZED);
		}

		const digest = sha256(token);
		if (validKeys.length === 0) {
			return refuse(
				"Server misconfiguration: no valid tokens configured",
				HTTP_STATUS.SERVICE_UNAVAILABLE
			);
		}
		const key = findKey(digest, validKeys);
		if (!key) {
			return refuse("Invalid authentication token", HTTP_STATUS.UNAUTHORIZED);
		}

		const auth = authOf(req);
		auth.clientIdentity = ClientIdentity.of(
			`client:${digest.toString("hex").slice(0, 32)}`
		);
		auth.apiKeyName = key.name;
		// Read by the edge-proxy for its access log, then hidden from the client.
		res.setHeader("x-actor", key.name);
		auth.apiKeyScopes = key.scopes;
		next();
	});
}
