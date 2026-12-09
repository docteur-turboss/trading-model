import { describe, expect, it, jest } from "@jest/globals";

const MOCK_CREATE_SERVER = jest.fn<(...args: any[]) => any>();
jest.mock("@trading-model/runtime-http/service-server-factory", () => ({
	createServiceServer: MOCK_CREATE_SERVER,
}));
jest.mock("../../src/infrastructure/config/env", () => ({
	ENV: { REDIS_URL: "redis://redis:6379" },
}));

import { createServer } from "../../src/application/server";

describe("model-evaluator readiness", () => {
	// The bus Redis is checked too (#2199); the check itself is tested in persistence.
	it("checks the SVID and the bus Redis", () => {
		void createServer();
		expect(
			MOCK_CREATE_SERVER.mock.calls[0][0].readiness.map(
				(check: { name: string }) => check.name
			)
		).toEqual(["svid", "redis"]);
	});
});
