jest.mock("node:https", () => ({ createServer: jest.fn() }));
jest.mock("node:http", () => ({ createServer: jest.fn() }));
jest.mock("../../src/configure-app", () => ({
	configureApp: jest.fn(),
	createHealthApp: jest.fn(() => "health-app"),
}));
jest.mock("../../src/mtls-auth", () => ({ MTLSAuthMiddleware: jest.fn() }));
jest.mock("../../src/mtls-authorization", () => ({
	MTLSAuthorizationMiddleware: jest.fn(() => "authorize-middleware"),
}));
jest.mock("../../src/response-protocol", () => ({
	ResponseProtocol: jest.fn(),
}));

import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { ServiceId } from "@trading-model/primitives/primitives";
import { configureApp } from "../../src/configure-app";
import { MTLSAuthMiddleware } from "../../src/mtls-auth";
import { MTLSAuthorizationMiddleware } from "../../src/mtls-authorization";
import { ResponseProtocol } from "../../src/response-protocol";
import { createServiceServer } from "../../src/service-server-factory";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "service-server-"));
const ENV = {
	PORT: 3000,
	TLS_KEY_PATH: path.join(DIR, "key.pem"),
	TLS_CERT_PATH: path.join(DIR, "cert.pem"),
	TLS_CA_PATH: path.join(DIR, "ca.pem"),
};
const writePems = (version: string) => {
	for (const file of [ENV.TLS_KEY_PATH, ENV.TLS_CERT_PATH, ENV.TLS_CA_PATH]) {
		fs.writeFileSync(
			file,
			`-----BEGIN X-----
${version}
-----END X-----
`
		);
	}
};

const mockApp = { use: jest.fn() };
const listen = jest.fn();
const close = jest.fn();
const healthListen = jest.fn();
const healthClose = jest.fn((cb) => cb());
const setSecureContext = jest.fn();

describe("createServiceServer", () => {
	beforeEach(() => {
		jest.clearAllMocks();
		writePems("v1");
		(configureApp as jest.Mock).mockReturnValue(mockApp);
		(https.createServer as jest.Mock).mockReturnValue({
			listen,
			close,
			setSecureContext,
		});
		(http.createServer as jest.Mock).mockReturnValue({
			listen: healthListen,
			close: healthClose,
		});
	});

	afterAll(() => fs.rmSync(DIR, { recursive: true, force: true }));

	const create = (extra = {}) => {
		const routes = jest.fn();
		return createServiceServer({
			env: { ...ENV },
			serviceId: ServiceId.of("api-gateway"),
			routes,
			...extra,
		}).then((server) => ({ server, routes }));
	};

	it("mounts mTLS, the ACL, the routes then ResponseProtocol in that order", async () => {
		const { routes } = await create();

		expect(configureApp).toHaveBeenCalledWith(undefined);
		expect(MTLSAuthorizationMiddleware).toHaveBeenCalledWith("api-gateway");
		expect(mockApp.use.mock.calls.map((c) => c[0])).toEqual([
			MTLSAuthMiddleware,
			"authorize-middleware",
			ResponseProtocol,
		]);
		expect(routes).toHaveBeenCalledWith(mockApp);
		expect(routes.mock.invocationCallOrder[0]).toBeGreaterThan(
			mockApp.use.mock.invocationCallOrder[1]
		);
		expect(routes.mock.invocationCallOrder[0]).toBeLessThan(
			mockApp.use.mock.invocationCallOrder[2]
		);
	});

	it("listens with TLSv1.3 and mandatory client certificates", async () => {
		await create();

		expect(https.createServer).toHaveBeenCalledWith(
			expect.objectContaining({
				requestCert: true,
				rejectUnauthorized: true,
				minVersion: "TLSv1.3",
			}),
			mockApp
		);
		expect(listen).toHaveBeenCalledWith(3000, expect.any(Function));
	});

	it("reloads a rewritten SVID once, keeps the old context otherwise", async () => {
		jest.useFakeTimers();
		const warn = jest.spyOn(process, "emitWarning").mockImplementation();
		close.mockImplementationOnce((cb) => cb());
		// Expires the loader cache left by the previous tests.
		jest.advanceTimersByTime(5000);
		const { server } = await create();

		jest.advanceTimersByTime(10_000);
		expect(setSecureContext).not.toHaveBeenCalled();

		writePems("v2-rotated");
		jest.advanceTimersByTime(10_000);
		expect(setSecureContext).toHaveBeenCalledTimes(1);
		expect(setSecureContext).toHaveBeenCalledWith(
			expect.objectContaining({
				key: expect.stringContaining("v2-rotated"),
				cert: expect.stringContaining("v2-rotated"),
				ca: expect.stringContaining("v2-rotated"),
				minVersion: "TLSv1.3",
			})
		);

		fs.rmSync(ENV.TLS_KEY_PATH);
		jest.advanceTimersByTime(10_000);
		expect(warn).toHaveBeenCalled();
		expect(setSecureContext).toHaveBeenCalledTimes(1);

		await server.close();
		expect(jest.getTimerCount()).toBe(0);
		warn.mockRestore();
		jest.useRealTimers();
	});

	it("serves the probes in plain HTTP on 3001, apart from the mTLS port", async () => {
		await create();

		expect(http.createServer).toHaveBeenCalledWith("health-app");
		expect(healthListen).toHaveBeenCalledWith(3001, expect.any(Function));
	});

	it("resolves close when the server closes and rejects on error", async () => {
		const { server } = await create();

		close.mockImplementationOnce((cb) => cb());
		await expect(server.close()).resolves.toBeUndefined();
		close.mockImplementationOnce((cb) => cb(new Error("close error")));
		await expect(server.close()).rejects.toThrow("close error");
		expect(healthClose).toHaveBeenCalledTimes(2);
	});
});
