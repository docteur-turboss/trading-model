import { isIP } from "node:net";
import { parseCommaSeparated } from "@trading-model/primitives/comma-separated";
import {
	Hostname,
	IPAddress,
	Port,
	URLString,
} from "@trading-model/primitives/primitives";
import { z } from "zod";

/** A Redis or Sentinel node, reached by IP address or DNS name. */
interface RedisNodeAddress {
	host: IPAddress | Hostname;
	port: Port;
}

/**
 * TLS towards Redis and the sentinels (issue #930, ADR-0047). `servername` is
 * the name the server certificate must carry: nodes are reached by the IP
 * Sentinel announces, which no certificate can list.
 */
export interface RedisTlsConfig {
	/** Path of the PEM CA that signed the server certificates. */
	caPath: string;
	servername: string;
}

export interface RedisSentinelConfig {
	sentinels: RedisNodeAddress[];
	name: string;
	/** ACL user of the data nodes (default user when absent). */
	username?: string;
	password?: string;
	/** Password the sentinels themselves require (`requirepass` on a sentinel). */
	sentinelPassword?: string;
	tls?: RedisTlsConfig;
}

export type RedisConnectionConfig =
	| { mode: "single"; url: URLString; tls?: RedisTlsConfig }
	| { mode: "sentinel"; config: RedisSentinelConfig };

/** How a service reaches Redis; each variable is described in docs/deployment/ENV.md. */
export const RedisEnvSchema = z.object({
	REDIS_URL: z.string().optional(),
	REDIS_SENTINELS: z.string().optional(),
	REDIS_SENTINEL_MASTER_NAME: z.string().optional(),
	REDIS_USERNAME: z.string().optional(),
	REDIS_PASSWORD: z.string().optional(),
	REDIS_SENTINEL_PASSWORD: z.string().optional(),
	REDIS_TLS_MODE: z.enum(["optional", "required"]).optional(),
	REDIS_TLS_CA: z.string().optional(),
	REDIS_TLS_SERVERNAME: z.string().optional(),
	JOURNAL_MIN_REPLICAS: z.coerce.number().int().min(0).default(0),
});

const DEFAULT_SENTINEL_MASTER_NAME = "mymaster";

/** Environment variables a service reads to reach Redis. */
export type RedisEnv = Omit<
	z.input<typeof RedisEnvSchema>,
	"JOURNAL_MIN_REPLICAS"
>;

/** Parses `host:port,host:port`; throws a RangeError on a malformed entry. */
export function parseRedisNodes(list: string): RedisNodeAddress[] {
	return parseCommaSeparated(list).map(_parseNode);
}

/**
 * The connection a service should open: through the sentinels when
 * REDIS_SENTINELS is set, to REDIS_URL otherwise, none when neither is.
 */
export function redisConnectionFromEnv(
	env: RedisEnv
): RedisConnectionConfig | undefined {
	const tls = _tlsFromEnv(env);
	const sentinels = env.REDIS_SENTINELS?.trim();
	if (sentinels) {
		return {
			mode: "sentinel",
			config: {
				sentinels: parseRedisNodes(sentinels),
				name: env.REDIS_SENTINEL_MASTER_NAME || DEFAULT_SENTINEL_MASTER_NAME,
				username: env.REDIS_USERNAME || undefined,
				password: env.REDIS_PASSWORD || undefined,
				sentinelPassword: env.REDIS_SENTINEL_PASSWORD || undefined,
				tls,
			},
		};
	}
	const url = env.REDIS_URL?.trim();
	return url ? { mode: "single", url: URLString.of(url), tls } : undefined;
}

function _tlsFromEnv(env: RedisEnv): RedisTlsConfig | undefined {
	const mode = env.REDIS_TLS_MODE?.trim() || "optional";
	if (mode === "optional") {
		return undefined;
	}
	if (mode !== "required") {
		throw new RangeError(
			`REDIS_TLS_MODE must be optional or required, got ${mode}`
		);
	}
	if (!env.REDIS_TLS_CA) {
		throw new RangeError("REDIS_TLS_MODE=required needs REDIS_TLS_CA");
	}
	return {
		caPath: env.REDIS_TLS_CA,
		servername: env.REDIS_TLS_SERVERNAME || "redis",
	};
}

function _parseNode(entry: string): RedisNodeAddress {
	const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(entry);
	if (!match) {
		throw new RangeError(`Redis node must be host:port, got ${entry}`);
	}
	const host = match[1] ?? match[2];
	return {
		host: isIP(host) ? IPAddress.of(host) : Hostname.of(host),
		port: Port.of(Number(match[3])),
	};
}
