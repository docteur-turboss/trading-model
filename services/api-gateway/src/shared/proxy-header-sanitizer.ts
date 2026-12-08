import crypto from "node:crypto";
import { HTTP_HEADERS } from "@trading-model/contracts/http-headers";
import type { ForwardableRequest } from "../domain/ports/gateway.port";
import { anonymizeIp, forwardedAddress } from "./anonymize-ip";

// x-real-ip carries the caller's address: only the anonymized
// X-Forwarded-For set below reaches the services.
// x-actor is set below from the API key: a client must not choose its own.
const BLOCKED_HEADERS = new Set([
	"x-api-key",
	"authorization",
	"host",
	"connection",
	"keep-alive",
	"x-real-ip",
	HTTP_HEADERS.X_ACTOR,
]);

const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

function serializeHeaderValue(value: string | string[]): string {
	return typeof value === "string" ? value : value.join(", ");
}

function addProxyHeaders(
	headers: Record<string, string>,
	req: ForwardableRequest
): void {
	headers[HTTP_HEADERS.X_FORWARDED_FOR] =
		anonymizeIp(
			forwardedAddress(req.headers) || (req.ip ?? req.socket.remoteAddress)
		) ?? "unknown";
	headers[HTTP_HEADERS.X_FORWARDED_PROTO] = "https";
	// A client id is logged and forwarded: keep only a bounded, well-formed one.
	const requestId = req.headers[HTTP_HEADERS.X_REQUEST_ID];
	headers[HTTP_HEADERS.X_REQUEST_ID] =
		typeof requestId === "string" && VALID_REQUEST_ID.test(requestId)
			? requestId
			: crypto.randomUUID();
	// The key name, never the key: services record it in the audit trail (ADR-0059).
	const actor = req.apiKeyName;
	if (actor) {
		headers[HTTP_HEADERS.X_ACTOR] = actor;
	}
}

/** `authTokenHeader` is configurable: the header carrying the key must not leave either. */
export function safeHeaders(
	req: ForwardableRequest,
	authTokenHeader: string
): Record<string, string> {
	const headers: Record<string, string> = {};
	const tokenHeader = authTokenHeader.toLowerCase();
	for (const [key, value] of Object.entries(req.headers)) {
		const name = key.toLowerCase();
		if (BLOCKED_HEADERS.has(name) || name === tokenHeader) {
			continue;
		}
		if (typeof value === "string" || Array.isArray(value)) {
			headers[key] = serializeHeaderValue(value);
		}
	}
	addProxyHeaders(headers, req);
	return headers;
}
