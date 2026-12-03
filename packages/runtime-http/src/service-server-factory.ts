import http from "node:http";
import https from "node:https";
import type {
	TlsEnvVars,
	TlsPemBundle,
} from "@trading-model/common/config/tls-paths";
import {
	buildTlsFromEnv,
	toSecureContextOptions,
} from "@trading-model/common/config/tls-paths";
import { Port, type ServiceId } from "@trading-model/primitives/primitives";
import type { Application } from "express";
import { configureApp, createHealthApp } from "./configure-app";
import {
	loadTlsPemBundleSync,
	TLS_RELOAD_CHECK_INTERVAL_MS,
} from "./http-tls-loader";
import { logger } from "./logger";
import { MTLSAuthMiddleware } from "./mtls-auth";
import { MTLSAuthorizationMiddleware } from "./mtls-authorization";
import type { ReadinessCheck } from "./readiness";
import { ResponseProtocol } from "./response-protocol";
import type { HttpServer } from "./shared/server-types";

export type { HttpServer };

/**
 * Plain-HTTP port of the kubelet probes (`/ping`, `/health/ready`): no
 * NetworkPolicy opens it to pods, the mTLS port stays strict (ADR-0091).
 */
export const HEALTH_PORT = Port.of(3001);

export interface ServiceServerOptions {
	env: TlsEnvVars & { PORT: number };
	/** Canonical SPIFFE service identity used as the ACL target for inbound authorization (ADR-0011). */
	serviceId: ServiceId;
	routes: (app: Application) => void;
	readiness?: ReadinessCheck[];
}

/**
 * Creates and starts the mTLS HTTPS server of a service (TLSv1.3, client certificate required)
 * and the plain-HTTP probe listener on {@link HEALTH_PORT}.
 * A rotated SVID is applied to the running server (ADR-0011).
 * Middleware order: Helmet (configureApp) → mTLS → caller ACL → routes → ResponseProtocol.
 * No rate limiter: callers are mTLS-authenticated services, the gateway limits external clients.
 */
// biome-ignore lint/suspicious/useAwait: callers await it, a start failure must reject
export async function createServiceServer(
	options: ServiceServerOptions
): Promise<HttpServer> {
	const tls = buildTlsFromEnv(options.env);
	const port = Port.of(options.env.PORT);
	const app = configureApp(options.readiness);
	app.use(MTLSAuthMiddleware);
	app.use(MTLSAuthorizationMiddleware(options.serviceId));
	options.routes(app);
	app.use(ResponseProtocol);

	// All three paths are set, so the bundle is complete.
	const loadBundle = () => loadTlsPemBundleSync(tls) as TlsPemBundle;
	// `setSecureContext` resets `minVersion` when it is not given again.
	const secureContext = (bundle: TlsPemBundle) => ({
		...toSecureContextOptions(bundle),
		minVersion: "TLSv1.3" as const,
	});
	let current = loadBundle();
	const server = https.createServer(
		{
			...secureContext(current),
			requestCert: true,
			rejectUnauthorized: true,
		},
		app
	);
	server.listen(port, () => {
		logger.info("HTTPS server listening", { context: { port, mtls: true } });
	});
	const healthServer = http.createServer(createHealthApp(options.readiness));
	healthServer.listen(HEALTH_PORT, () => {
		logger.info("Health probe server listening", {
			context: { port: HEALTH_PORT, mtls: false },
		});
	});
	const reloadTimer = setInterval(() => {
		try {
			const bundle = loadBundle();
			if (bundle !== current) {
				server.setSecureContext(secureContext(bundle));
				current = bundle;
				logger.info("TLS context reloaded");
			}
		} catch (err) {
			logger.error("Failed to reload TLS context", { context: { err } });
		}
	}, TLS_RELOAD_CHECK_INTERVAL_MS);
	reloadTimer.unref();

	const closeServer = (listener: http.Server) =>
		new Promise<void>((resolve, reject) => {
			listener.close((err) => (err ? reject(err) : resolve()));
		});
	return {
		close: async () => {
			clearInterval(reloadTimer);
			await Promise.all([closeServer(server), closeServer(healthServer)]);
		},
	};
}
