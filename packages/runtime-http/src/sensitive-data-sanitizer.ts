import { isSensitiveKey, sanitizeForLog } from "./sanitize";

export { isSensitiveKey };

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
