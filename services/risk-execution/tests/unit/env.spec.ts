import { describe, expect, it, jest } from "@jest/globals";

const REQUIRED_ENV = {
	NODE_ENV: "test",
	TLS_KEY_PATH: "/k.pem",
	TLS_CERT_PATH: "/c.pem",
	TLS_CA_PATH: "/ca.pem",
	SERVICE_NAME: "risk-execution",
	INSTANCE_ID: "i-1",
};

const load = (actor?: string): string => {
	const saved = { ...process.env };
	Object.assign(process.env, REQUIRED_ENV, { RISK_OWNER_ACTOR: actor });
	if (actor === undefined) {
		delete process.env.RISK_OWNER_ACTOR;
	}
	try {
		let owner = "";
		jest.isolateModules(() => {
			owner = require("../../src/config/env").ENV.RISK_OWNER_ACTOR;
		});
		return owner;
	} finally {
		process.env = saved;
	}
};

describe("RISK_OWNER_ACTOR", () => {
	it("defaults to a key name the gateway accepts and refuses one it never could", () => {
		expect(load()).toBe("op-02");
		expect(load("svc-owner")).toBe("svc-owner");
		expect(() => load("owner")).toThrow();
		expect(() => load("op-owner")).toThrow();
	});
});
