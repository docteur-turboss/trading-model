import { URLString } from "@trading-model/primitives/primitives";
import { z } from "zod";

/**
 * TLS towards Redis (issue #930, ADR-0047). `servername` is the name the
 * server certificate must carry.
 */
export interface RedisTlsConfig {
	/** Path of the PEM CA that signed the server certificate. */
	caPath: string;
	servername: string;
}

export interface RedisConnectionConfig {
	url: URLString;
	/** ACL user and password, when the URL carries none (K8s, ADR-0047). */
	username?: string;
	password?: string;
	tls?: RedisTlsConfig;
}

/** How a service reaches Redis; each variable is described in docs/deployment/ENV.md. */
export const RedisEnvSchema = z.object({
	REDIS_URL: z.string().optional(),
	REDIS_USERNAME: z.string().optional(),
	REDIS_PASSWORD: z.string().optional(),
	REDIS_TLS_MODE: z.enum(["optional", "required"]).optional(),
	REDIS_TLS_CA: z.string().optional(),
	REDIS_TLS_SERVERNAME: z.string().optional(),
});

/** Environment variables a service reads to reach Redis. */
export type RedisEnv = z.input<typeof RedisEnvSchema>;

/** The connection a service should open to REDIS_URL, none when it is unset. */
export function redisConnectionFromEnv(
	env: RedisEnv
): RedisConnectionConfig | undefined {
	const tls = _tlsFromEnv(env);
	const url = env.REDIS_URL?.trim();
	return url
		? {
				url: URLString.of(url),
				username: env.REDIS_USERNAME || undefined,
				password: env.REDIS_PASSWORD || undefined,
				tls,
			}
		: undefined;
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
