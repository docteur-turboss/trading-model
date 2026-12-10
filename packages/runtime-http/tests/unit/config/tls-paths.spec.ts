import { describe, expect, it } from "@jest/globals";
import { buildTlsFromEnv } from "../../../src/config/tls-paths";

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
});
