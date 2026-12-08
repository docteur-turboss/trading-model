import { describe, expect, it, jest } from "@jest/globals";

const REQUIRED_ENV: Record<string, string> = {
	NODE_ENV: "test",
	TLS_KEY_PATH: "/some/key.pem",
	TLS_CERT_PATH: "/some/cert.pem",
	TLS_CA_PATH: "/some/ca.pem",
	SERVICE_NAME: "audit",
	INSTANCE_ID: "instance-1",
};

describe("env validation", () => {
	it("should succeed when all required env vars are set", () => {
		jest.isolateModules(() => {
			Object.assign(process.env, REQUIRED_ENV);

			const { ENV } = require("../../../src/infrastructure/config/env") as {
				ENV: Record<string, unknown>;
			};

			expect(ENV).toMatchObject(REQUIRED_ENV);
		});
	});

	it("should throw when required env var TLS_KEY_PATH is missing", () => {
		jest.isolateModules(() => {
			Object.assign(process.env, REQUIRED_ENV);
			delete process.env.TLS_KEY_PATH;

			expect(() => {
				require("../../../src/infrastructure/config/env");
			}).toThrow();
		});
	});
});
