const MAX_DEPTH = 10;

export function sanitizePayload(value: unknown, depth = 0): unknown {
	if (depth >= MAX_DEPTH) {
		throw new Error("Payload exceeds maximum nesting depth");
	}
	if (Array.isArray(value)) {
		return value.map((item) => sanitizePayload(item, depth + 1));
	}
	if (typeof value !== "object" || value === null) {
		return value;
	}
	const sanitized: Record<string, unknown> = {};
	for (const [key, val] of Object.entries(value)) {
		sanitized[key] = sanitizePayload(val, depth + 1);
	}
	return sanitized;
}
