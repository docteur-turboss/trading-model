import type { SecureContextOptions } from "node:tls";
import {
	type CaPem,
	type CertPem,
	FilePath,
	type KeyPem,
} from "@trading-model/primitives/primitives";
import { z } from "zod";

export interface TlsPaths {
	caPath: FilePath;
	certPath: FilePath;
	keyPath: FilePath;
}

export const TlsEnvVarsSchema = z.object({
	TLS_KEY_PATH: z.string().min(1),
	TLS_CERT_PATH: z.string().min(1),
	TLS_CA_PATH: z.string().min(1),
});
export type TlsEnvVars = z.infer<typeof TlsEnvVarsSchema>;

export interface TlsPemBundle {
	keyPem: KeyPem;
	certPem: CertPem;
	caPem: CaPem;
}

export function toSecureContextOptions(
	bundle: TlsPemBundle
): SecureContextOptions {
	return {
		key: bundle.keyPem,
		cert: bundle.certPem,
		ca: bundle.caPem,
	};
}

export function buildTlsFromEnv(env: TlsEnvVars): TlsPaths {
	return {
		certPath: FilePath.of(env.TLS_CERT_PATH),
		keyPath: FilePath.of(env.TLS_KEY_PATH),
		caPath: FilePath.of(env.TLS_CA_PATH),
	};
}
