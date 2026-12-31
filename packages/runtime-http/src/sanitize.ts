import { errorProp } from "@trading-model/contracts/errors";
import type { JsonObject } from "@trading-model/primitives/primitives";

/** Linear scan: a lazy regex is O(n²) on many BEGIN markers without END. */
function redactPem(text: string): string {
	let out = "";
	let pos = 0;
	let begin = text.indexOf("-----BEGIN");
	while (begin >= 0) {
		const end = text.indexOf("-----END", begin);
		const close = end < 0 ? -1 : text.indexOf("-----", end + 8);
		if (close < 0) {
			break;
		}
		out += `${text.slice(pos, begin)}[REDACTED PEM]`;
		pos = close + 5;
		begin = text.indexOf("-----BEGIN", pos);
	}
	return out + text.slice(pos);
}

// Partial, case-insensitive: catches accessToken, x-api-key, X-Signature. False positives (e.g. tokenCount) are accepted; bare /key/ is not matched (cacheKey, idempotencyKey stay readable).
const SENSITIVE_KEY_PATTERNS = [
	/token|secret|password|passwd|signature|hmac|authorization|cookie|api[-_]?key|private[-_]?key/i,
	/^tls[-_]?(key|cert|ca)$/i,
	/^certificatepath$/i,
	/^keycertificatepath$/i,
	/^rootcacertpath$/i,
	/^ip$/i,
	/^ip[-_]?address$/i,
	/^remote[-_]?address$/i,
	/^x[-_]?forwarded[-_]?for$/i,
	/^client[-_]?ip$/i,
	/^peer[-_]?address$/i,
];

export function isSensitiveKey(key: string): boolean {
	return SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

// Every quantifier is bounded or single-pass: time stays linear on a long string.
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@]*):[^\s/]*@/gi;
const BEARER_BASIC = /\b(Bearer|Basic)\s+[\w~+/.=-]+/gi;
const JWT = /\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]*/g;
const TOKEN_PREFIX =
	/\b(?:gh[pousr]_\w{20,}|github_pat_\w{20,}|AGE-SECRET-KEY-1[A-Z0-9]{20,})/g;
const KEY_VALUE =
	/([\w.-]{1,64})(["']?\s*[=:]\s*["']?)(?![\w.-]{1,64}["']?\s*[=:])([^\s"'&,;]+)/g;

/** Masks PEM blocks and the secret shapes written in free text. */
function redactText(text: string): string {
	return redactPem(text)
		.replace(URL_CREDENTIALS, "$1:[REDACTED]@")
		.replace(BEARER_BASIC, "$1 [REDACTED]")
		.replace(JWT, "[REDACTED]")
		.replace(TOKEN_PREFIX, "[REDACTED]")
		.replace(KEY_VALUE, (match, key: string, sep: string) =>
			isSensitiveKey(key) ? `${key}${sep}[REDACTED]` : match
		);
}

const Visited = new WeakSet<object>();

function _sanitizeError(err: Error): JsonObject {
	const code = errorProp(err, "code");
	const cause = errorProp(err, "cause");
	return {
		name: err.name,
		message: redactText(err.message),
		...(typeof code === "string" || typeof code === "number" ? { code } : {}),
		...(err.stack ? { stack: sanitizeForLog(err.stack) } : {}),
		// Wrapped errors (createAppError({ cause })) carry the root cause here.
		...(cause === undefined
			? {}
			: { cause: sanitizeForLog(cause) as JsonObject }),
	};
}

/** Masks PEM and secrets written in text, in strings and flattens Errors; other values are returned as is (JSON.stringify recurses into them). */
export function sanitizeForLog(value: unknown): unknown {
	if (typeof value === "object" && value !== null) {
		if (Visited.has(value)) {
			return "[Circular]";
		}
		Visited.add(value);
		try {
			return value instanceof Error ? _sanitizeError(value) : value;
		} finally {
			Visited.delete(value);
		}
	}
	if (typeof value === "string") {
		return redactText(value);
	}
	return value;
}
