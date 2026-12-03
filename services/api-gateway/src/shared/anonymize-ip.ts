import type { IncomingHttpHeaders } from "node:http";

const IPV4_PREFIX = "::ffff:";

/**
 * First X-Forwarded-For address: the edge proxy, the only caller the gateway
 * ACL allows, overwrites the header with the client address (its /24).
 */
export function forwardedAddress(
	headers: IncomingHttpHeaders
): string | undefined {
	const forwarded = headers["x-forwarded-for"];
	return (Array.isArray(forwarded) ? forwarded[0] : forwarded)
		?.split(",")[0]
		?.trim();
}

export function anonymizeIp(
	raw: string | undefined | null
): string | undefined {
	if (!raw) {
		return;
	}
	const ip = raw.startsWith(IPV4_PREFIX) ? raw.slice(IPV4_PREFIX.length) : raw;
	if (ip.includes(":")) {
		const [head = "", tail] = ip.split("::");
		const headGroups = head ? head.split(":") : [];
		const tailGroups = tail ? tail.split(":") : [];
		const fill =
			tail === undefined
				? 0
				: Math.max(0, 8 - headGroups.length - tailGroups.length);
		const groups = [
			...headGroups,
			...new Array<string>(fill).fill("0"),
			...tailGroups,
		];
		return `${groups.slice(0, 3).join(":")}::`;
	}
	const dot = ip.lastIndexOf(".");
	if (dot === -1) {
		return ip;
	}
	return `${ip.slice(0, dot)}.0`;
}
