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

export function safeHeaders(req: ForwardableRequest): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const [key, value] of Object.entries(req.headers)) {
		if (BLOCKED_HEADERS.has(key.toLowerCase())) {
			continue;
		}
		if (typeof value === "string") {
			headers[key] = value;
		} else if (Array.isArray(value)) {
			headers[key] = value.join(", ");
		}
	}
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
	if (req.apiKeyName) {
		headers[HTTP_HEADERS.X_ACTOR] = req.apiKeyName;
	}
	return headers;
}
