import { createPublicKey, type JsonWebKeyInput, verify } from "node:crypto";
import { logger } from "@trading-model/runtime-http/logger";
import type { NextFunction, Request, Response } from "express";

type JsonWebKey = Record<string, unknown>;

export interface AccessConfig {
	/** Team domain, e.g. `https://<team>.cloudflareaccess.com`; its `/cdn-cgi/access/certs` holds the signing keys. */
	issuer?: string;
	audience?: string;
	/** The single address allowed in. */
	email?: string;
}

const KEYS_TTL_MS = 5 * 60_000;
/** Minimum delay between two key reads: after a failure, and for an unknown `kid` (key rotation). */
const KEYS_RETRY_MS = 60_000;
const decode = (part: string) => Buffer.from(part, "base64url");
const json = (part: string): Record<string, unknown> =>
	JSON.parse(decode(part).toString("utf8"));

/**
 * Verifies the Cloudflare Access token (`Cf-Access-Jwt-Assertion`) of every request:
 * RS256 signature, issuer, audience, expiry and the one allowed address. Any failure,
 * an incomplete config or unreachable keys answers 403, never a pass-through.
 * Refusals are logged with a reason only, never the token or the address.
 */
export function createAccessGuard(
	config: AccessConfig,
	fetchKeys: (
		url: string
	) => Promise<{ keys: (JsonWebKey & { kid?: string })[] }> = async (url) => {
		const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
		if (!res.ok) {
			throw new Error(`keys ${res.status}`);
		}
		return res.json();
	},
	now: () => number = Date.now
) {
	let keys: (JsonWebKey & { kid?: string })[] = [];
	let readAt = Number.NEGATIVE_INFINITY;
	let failedAt = Number.NEGATIVE_INFINITY;
	let reading: Promise<void> | undefined;

	/** One read at a time, shared by concurrent requests; none for a minute after a failure. */
	function readKeys(issuer: string) {
		if (now() - failedAt < KEYS_RETRY_MS) {
			throw new Error("keys unavailable");
		}
		reading ??= fetchKeys(`${issuer}/cdn-cgi/access/certs`)
			.then(
				(body) => {
					keys = body.keys;
					readAt = now();
				},
				(error) => {
					failedAt = now();
					throw error;
				}
			)
			.finally(() => {
				reading = undefined;
			});
		return reading;
	}

	async function keyFor(issuer: string, kid: unknown) {
		const age = now() - readAt;
		if (
			age > KEYS_TTL_MS ||
			(age > KEYS_RETRY_MS && !keys.some((key) => key.kid === kid))
		) {
			await readKeys(issuer);
		}
		return keys.find((key) => key.kid === kid);
	}

	async function check(token: string | undefined): Promise<string | undefined> {
		const issuer = config.issuer?.replace(/\/+$/, "");
		const email = config.email?.toLowerCase();
		const { audience } = config;
		if (!(issuer && audience && email)) {
			return "not-configured";
		}
		const parts = token?.split(".");
		if (parts?.length !== 3) {
			return "no-token";
		}
		const header = json(parts[0]);
		const claims = json(parts[1]);
		if (header.alg !== "RS256") {
			return "bad-alg";
		}
		const jwk = await keyFor(issuer, header.kid);
		if (!jwk) {
			return "unknown-key";
		}
		const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
		if (
			!verify(
				"RSA-SHA256",
				signed,
				createPublicKey({ key: jwk as JsonWebKeyInput["key"], format: "jwk" }),
				decode(parts[2])
			)
		) {
			return "bad-signature";
		}
		const aud = [claims.aud].flat();
		if (claims.iss !== issuer) {
			return "bad-issuer";
		}
		if (!aud.includes(audience)) {
			return "bad-audience";
		}
		if (typeof claims.exp !== "number" || claims.exp * 1000 <= now()) {
			return "expired";
		}
		return typeof claims.email === "string" &&
			claims.email.toLowerCase() === email
			? undefined
			: "other-identity";
	}

	return async (req: Request, res: Response, next: NextFunction) => {
		let reason: string | undefined;
		try {
			reason = await check(req.header("cf-access-jwt-assertion"));
		} catch (error) {
			logger.warn("access check failed", {
				error: error instanceof Error ? error.name : "unknown",
			});
			reason = "invalid";
		}
		if (reason === undefined) {
			next();
			return;
		}
		logger.warn("access refused", { reason });
		res.status(403).json({ error: "Forbidden" });
	};
}
