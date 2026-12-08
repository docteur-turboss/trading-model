import { describe, expect, it, jest } from "@jest/globals";

const MOCK_APP = {
	use: jest.fn<(...args: any[]) => any>(),
	get: jest.fn<(...args: any[]) => any>(),
};
const MOCK_CREATE_SECURE_SERVER = jest
	.fn<(...args: any[]) => any>()
	.mockReturnValue({ close: jest.fn<(...args: any[]) => any>() });

jest.mock("@trading-model/runtime-http/service-server-factory", () => ({
	createServiceServer: MOCK_CREATE_SECURE_SERVER,
}));

jest.mock("../../../src/adapters/inbound/http/routes", () => ({
	FINANCIAL_ROUTES: jest.fn((..._args: any[]) => MOCK_APP),
}));

jest.mock("../../../src/infrastructure/config/env", () => ({
	ENV: {
		PORT: 3000,
		TLS_KEY_PATH: "/etc/tls/key.pem",
		TLS_CERT_PATH: "/etc/tls/cert.pem",
		TLS_CA_PATH: "/etc/tls/ca.pem",
	},
}));

const MOCK_PING = jest.fn<() => Promise<void>>().mockResolvedValue();
jest.mock("../../../src/config/db", () => ({ pingDatabase: MOCK_PING }));

import { createServer } from "../../../src/application/server";

function mysqlReadiness(): () => Promise<boolean> {
	void createServer();
	const options: any = MOCK_CREATE_SECURE_SERVER.mock.calls.at(-1)?.[0];
	return options.readiness.find((check: any) => check.name === "mysql").check;
}

describe("app/server", () => {
	it("checks the SVID", () => {
		mysqlReadiness();
		const options: any = MOCK_CREATE_SECURE_SERVER.mock.calls.at(-1)?.[0];
		expect(options.readiness.map((c: any) => c.name)).toContain("svid");
	});

	it("reports MySQL ready when the ping succeeds", async () => {
		await expect(mysqlReadiness()()).resolves.toBe(true);
	});

	it("reports MySQL down when the ping fails", async () => {
		MOCK_PING.mockRejectedValueOnce(new Error("ECONNREFUSED"));
		await expect(mysqlReadiness()()).rejects.toThrow("ECONNREFUSED");
	});
});
