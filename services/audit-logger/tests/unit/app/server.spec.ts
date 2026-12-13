import { describe, expect, it, jest } from "@jest/globals";
import { fn } from "../../helpers/mock";

const MOCK_APP = { use: fn(), get: fn() };
const MOCK_SERVER = { raw: MOCK_APP };
const MOCK_EVENTS_ROUTES = fn();
jest.mock("@trading-model/runtime-http/service-server-factory", () => ({
	createServiceServer: jest.fn((..._args: any[]) =>
		Promise.resolve(MOCK_SERVER)
	),
}));

jest.mock("../../../src/infrastructure/config/env", () => ({
	ENV: {
		TLS_KEY_PATH: "/some/key.pem",
		TLS_CERT_PATH: "/some/cert.pem",
		TLS_CA_PATH: "/some/ca.pem",
	},
}));

jest.mock("../../../src/adapters/inbound/http/events.routes", () => ({
	eventsRoutes: jest.fn((..._args: any[]) => MOCK_EVENTS_ROUTES),
}));

import { createServiceServer } from "@trading-model/runtime-http/service-server-factory";
import { eventsRoutes } from "../../../src/adapters/inbound/http/events.routes";
import { createServer } from "../../../src/application/server";

describe("createServer", () => {
	it("should create a secure server and register all routes", async () => {
		const auditRepo = { insert: fn() } as any;
		let ready = false;
		const pool = { query: jest.fn(async (..._args: any[]) => [[]]) } as any;

		const server = await createServer(auditRepo, pool, () => ready);

		expect(server).toBe(MOCK_SERVER);
		expect(createServiceServer).toHaveBeenCalledWith(
			expect.objectContaining({
				serviceId: "audit-logger",
			})
		);

		const secureServerOptions = (
			createServiceServer as jest.Mock<(...args: any[]) => any>
		).mock.calls[0][0] as any;

		secureServerOptions.routes(MOCK_APP);

		expect(secureServerOptions.readiness).toContainEqual(
			expect.objectContaining({ name: "svid" })
		);

		const mysqlCheck = secureServerOptions.readiness.find(
			(c: { name: string } | undefined) => c?.name === "mysql"
		);
		expect(await mysqlCheck.check()).toBe(false);
		ready = true;
		expect(await mysqlCheck.check()).toBe(true);
		expect(pool.query).toHaveBeenCalledWith("SELECT 1");

		expect(eventsRoutes).toHaveBeenCalledWith(auditRepo);

		expect(MOCK_APP.use).toHaveBeenCalledWith("/", MOCK_EVENTS_ROUTES);
	});
});
