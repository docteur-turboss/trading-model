import type { SecureContextOptions } from "node:tls";
import {
	type CaPem,
	type CertPem,
	FilePath,
	type KeyPem,
} from "@trading-model/primitives/primitives";
import { z } from "zod";

/** Canonical type for TLS file paths used across all services. */
export interface TlsPaths {
	caPath: FilePath;
	certPath: FilePath;
	keyPath: FilePath;
}

/** Zod schema for the TLS env trio. */
export const TlsEnvVarsSchema = z.object({
	TLS_KEY_PATH: z.string().min(1),
	TLS_CERT_PATH: z.string().min(1),
	TLS_CA_PATH: z.string().min(1),
});
export type TlsEnvVars = z.infer<typeof TlsEnvVarsSchema>;

/** In-memory TLS PEM content (key, certificate, CA chain). */
export interface TlsPemBundle {
	keyPem: KeyPem;
	certPem: CertPem;
	caPem: CaPem;
}

/** Converts a TlsPemBundle to the object shape expected by tls.createServer / setSecureContext. */
export function toSecureContextOptions(
	bundle: TlsPemBundle
): SecureContextOptions {
	return {
		key: bundle.keyPem,
		cert: bundle.certPem,
		ca: bundle.caPem,
	};
}

/** TlsPaths of the TLS env trio. */
export function buildTlsFromEnv(env: TlsEnvVars): TlsPaths {
	return {
		certPath: FilePath.of(env.TLS_CERT_PATH),
		keyPath: FilePath.of(env.TLS_KEY_PATH),
		caPath: FilePath.of(env.TLS_CA_PATH),
	};
}
