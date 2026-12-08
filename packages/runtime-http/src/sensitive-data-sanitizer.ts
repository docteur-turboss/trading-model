import { sanitizeForLog } from "./sanitize";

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

/** True when a key name matches a sensitive pattern. */
export function isSensitiveKey(key: string): boolean {
	return SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

/**
 * JSON-stringifies a value with the values of sensitive keys redacted, BigInts
 * as strings and circular references as `[Circular]`.
 */
export function safeStringify(value: unknown): string {
	// Ancestor stack: a shared, non-circular reference is serialized each time.
	const ancestors: unknown[] = [];
	return JSON.stringify(value, function (this: unknown, key, val: unknown) {
		const transformed =
			key && isSensitiveKey(key)
				? "[REDACTED]"
				: typeof val === "string" || val instanceof Error
					? sanitizeForLog(val)
					: val;
		if (typeof transformed === "bigint") {
			return transformed.toString();
		}
		if (typeof transformed === "object" && transformed !== null) {
			while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
				ancestors.pop();
			}
			if (ancestors.includes(transformed)) {
				return "[Circular]";
			}
			ancestors.push(transformed);
		}
		return transformed;
	});
}
