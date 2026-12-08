import { describe, expect, it } from "@jest/globals";
import type { TlsPemBundle } from "../../../src/config/tls-paths";
import {
	buildTlsFromEnv,
	toSecureContextOptions,
} from "../../../src/config/tls-paths";

const env = {
	TLS_CERT_PATH: "/etc/certs/cert.pem",
	TLS_KEY_PATH: "/etc/certs/key.pem",
	TLS_CA_PATH: "/etc/certs/ca.pem",
};

describe("buildTlsFromEnv", () => {
	it("should create a TlsPaths object from env dictionary", () => {
		expect(buildTlsFromEnv(env)).toEqual({
			certPath: env.TLS_CERT_PATH,
			keyPath: env.TLS_KEY_PATH,
			caPath: env.TLS_CA_PATH,
		});
	});

	it.each(Object.keys(env))("should throw when %s is empty", (name) => {
		expect(() => buildTlsFromEnv({ ...env, [name]: "" })).toThrow(
			"FilePath must be a non-empty string"
		);
	});
});

describe("toSecureContextOptions", () => {
	it("should map the PEM bundle fields", () => {
		const bundle = {
			keyPem: "key-pem",
			certPem: "cert-pem",
			caPem: "ca-pem",
		} as unknown as TlsPemBundle;
		expect(toSecureContextOptions(bundle)).toEqual({
			key: "key-pem",
			cert: "cert-pem",
			ca: "ca-pem",
		});
	});
});
