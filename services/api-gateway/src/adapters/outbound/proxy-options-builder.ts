import type https from "node:https";
import { HostPort } from "@trading-model/primitives/service-identity";
import {
	buildTlsFromEnv,
	type TlsEnvVars,
} from "@trading-model/runtime-http/config/tls-paths";
import { buildHttpsAgentOptions } from "@trading-model/runtime-http/http-tls-loader";
import type { ProxyRequestOptions } from "../../domain/ports/gateway.port";
import type { Env } from "../../infrastructure/config/env";
import { safeHeaders } from "../../shared/proxy-header-sanitizer";

/**
 * The outbound leg presents the gateway's own SVID so services can authenticate
 * it via mTLS/ACL (ADR-0011). Read through the TLS loader cache, so
 * a renewed certificate is picked up within 5 s. The target's service name
 * is checked against the `spiffe://` URI SAN of its SVID (ADR-0011), chained to
 * the SPIFFE CA.
 */
export function buildProxyOptions(
	{ target, req, path, serviceName }: ProxyRequestOptions,
	env: Env
): https.RequestOptions {
	const url = new URL(path, `https://${HostPort.toAddress(target)}`);
	return {
		hostname: target.host,
		port: target.port,
		path: url.pathname + url.search,
		method: req.method,
		headers: safeHeaders(req, env.AUTH_TOKEN_HEADER),
		rejectUnauthorized: true,
		...(buildHttpsAgentOptions(
			buildTlsFromEnv(env as TlsEnvVars),
			serviceName
		) ?? {}),
	};
}
