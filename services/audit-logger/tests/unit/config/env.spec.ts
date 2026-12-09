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
	it("should accept the required env vars and throw when TLS_KEY_PATH is missing", () => {
		const load = () => require("../../../src/infrastructure/config/env").ENV;
		Object.assign(process.env, REQUIRED_ENV);
		jest.isolateModules(() => expect(load()).toMatchObject(REQUIRED_ENV));
		delete process.env.TLS_KEY_PATH;
		jest.isolateModules(() => expect(load).toThrow());
	});
});
