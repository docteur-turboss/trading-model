import { describe, expect, it, jest } from "@jest/globals";
import { fn } from "../../helpers/mock";

const MOCK_LOGGER = { info: fn(), warn: fn(), error: fn(), debug: fn() };

jest.mock("@trading-model/runtime-http/logger", () => ({
	logger: MOCK_LOGGER,
}));

jest.mock("@trading-model/contracts/logger-registry", () => ({
	getLogger: () => MOCK_LOGGER,
	setLogger: fn(),
}));

let capturedOptions: any;

jest.mock("@trading-model/runtime-http/bootstrap", () => ({
	createBootstrap: jest.fn((options: any) => {
		capturedOptions = options;
		return { server: null, shutdown: fn() };
	}),
}));

jest.mock("@trading-model/runtime-http/telemetry", () => ({
	startTelemetry: fn(),
	shutdownTelemetry: fn(),
}));

jest.mock("../../../src/config/env", () => ({
	ENV: {
		PORT: 3001,
		INSTANCE_ID: "instance-1",
		AUDIT_RETENTION_DAYS: 1827,
		AUDIT_CHAIN_INTERVAL_MS: 900000,
		AUDIT_ANCHOR_PREFIX: "audit-chain/",
		AUDIT_ANCHOR_REGION: "us-east-1",
		AUDIT_ANCHOR_REQUIRED: false,
	},
}));

const STOP_CHAIN_AUDIT = fn();
jest.mock("@trading-model/runtime-http/timer-handle", () => ({
	startJobLoop: () => STOP_CHAIN_AUDIT,
}));

const MOCK_AUDIT_REPOSITORY_INSTANCE = { findById: fn() };

jest.mock(
	"../../../src/adapters/outbound/persistence/audit-repository",
	() => ({
		AuditRepository: jest.fn(
			(..._args: any[]) => MOCK_AUDIT_REPOSITORY_INSTANCE
		),
	})
);

const MOCK_HTTP_SERVER = {};
jest.mock("../../../src/application/server", () => ({
	createServer: jest.fn((..._args: any[]) => MOCK_HTTP_SERVER),
	PING_TIMEOUT_MS: 2000,
}));
jest.mock("@trading-model/persistence/mysql-ping", () => ({
	createPingPool: jest.fn(() => MOCK_PING_POOL),
}));

const MOCK_PING_POOL = { end: fn() };
const MOCK_POOL = { query: fn(), end: fn() };

jest.mock("mysql2/promise", () => ({
	createPool: jest.fn((..._args: any[]) => MOCK_POOL),
}));

const MOCK_BROKER_MESSAGE_INSTANCE = {
	subscribe: fn(),
	stop: fn(),
};

jest.mock("@trading-model/messaging-client/create-bus-client", () => ({
	busJournalFromEnv: jest.fn(() => ({})),
}));

jest.mock("@trading-model/messaging-client", () => ({
	__esModule: true,
	default: fn().mockImplementation(() => MOCK_BROKER_MESSAGE_INSTANCE),
}));

import "../../../src/application/index";
import { createServer } from "../../../src/application/server";

jest.setTimeout(30000);

describe("Audit Logger entry point (index.ts)", () => {
	it("starts, then stops and releases every resource once", async () => {
		expect(await capturedOptions.createServer()).toBe(MOCK_HTTP_SERVER);
		expect(createServer).toHaveBeenCalledWith(
			MOCK_AUDIT_REPOSITORY_INSTANCE,
			MOCK_PING_POOL
		);
		expect(MOCK_PING_POOL).not.toBe(MOCK_POOL);
		capturedOptions.onStart();
		await capturedOptions.onStop();
		await capturedOptions.onStop();

		expect(STOP_CHAIN_AUDIT).toHaveBeenCalledTimes(1);
		expect(MOCK_BROKER_MESSAGE_INSTANCE.stop).toHaveBeenCalledTimes(1);
		expect(MOCK_POOL.end).toHaveBeenCalledTimes(1);
		expect(MOCK_PING_POOL.end).toHaveBeenCalledTimes(1);
	});

	it("fails the start while MySQL is down", async () => {
		MOCK_POOL.query.mockRejectedValueOnce(new Error("ECONNREFUSED"));
		await expect(capturedOptions.createServer()).rejects.toThrow(
			"ECONNREFUSED"
		);
	});
});
