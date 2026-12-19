import type https from "node:https";
import {
	buildTlsFromEnv,
	type TlsEnvVars,
} from "@trading-model/runtime-http/config/tls-paths";
import { buildHttpsAgentOptions } from "@trading-model/runtime-http/http-tls-loader";
import { getKeepAliveAgent } from "@trading-model/runtime-http/http-utils";
import type {
	GatewaySettings as Env,
	ProxyRequestOptions,
} from "../../domain/ports/gateway.port";
import { safeHeaders } from "../../shared/proxy-header-sanitizer";

/** Every service listens on HTTPS port 3000 behind its DNS name, no registry (ADR-0072). */
const SERVICE_PORT = 3000;

/**
 * The outbound leg presents the gateway's own SVID so services can authenticate
 * it via mTLS/ACL (ADR-0011). Read through the TLS loader cache, so
 * a renewed certificate is picked up within 5 s. The target's service name
 * is checked against the `spiffe://` URI SAN of its SVID (ADR-0011), chained to
 * the SPIFFE CA.
 */
export function buildProxyOptions(
	{ req, path, serviceName }: ProxyRequestOptions,
	env: Env
): https.RequestOptions {
	const url = new URL(path, `https://${serviceName}:${SERVICE_PORT}`);
	return {
		hostname: serviceName,
		port: SERVICE_PORT,
		path: url.pathname + url.search,
		method: req.method,
		headers: safeHeaders(req),
		rejectUnauthorized: true,
		agent: getKeepAliveAgent(),
		...(buildHttpsAgentOptions(
			buildTlsFromEnv(env as TlsEnvVars),
			serviceName
		) ?? {}),
	};
}
