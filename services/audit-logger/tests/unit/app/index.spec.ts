import { fn } from "../../helpers/mock";
import { describe, expect, it, jest } from "@jest/globals";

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

jest.mock("../../../src/infrastructure/config/env", () => ({
	ENV: {
		MONGODB_URI: "mongodb://localhost:27017/audit-logger",
		PORT: 3001,
		TLS_KEY_PATH: "/some/key.pem",
		TLS_CERT_PATH: "/some/cert.pem",
		TLS_CA_PATH: "/some/ca.pem",
		INSTANCE_ID: "instance-1",
		AUDIT_RETENTION_DAYS: 1827,
		AUDIT_CHAIN_INTERVAL_MS: 900000,
		AUDIT_ANCHOR_PREFIX: "audit-chain/",
		AUDIT_ANCHOR_REGION: "us-east-1",
		AUDIT_ANCHOR_REQUIRED: false,
	},
}));

const MOCK_CHAIN_AUDIT_SCHEDULER = {
	start: fn(),
	stop: fn(),
};
jest.mock("../../../src/application/audit-chain/chain-audit-scheduler", () => ({
	ChainAuditScheduler: jest.fn((..._args: any[]) => MOCK_CHAIN_AUDIT_SCHEDULER),
}));

const MOCK_AUDIT_REPOSITORY_INSTANCE = {
	findById: fn(),
	ensureIndexes: fn(),
	warmStats: fn(),
};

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
}));

const MOCK_DB = { collection: fn() };
const MOCK_MONGO_CLIENT = {
	connect: fn(),
	db: jest.fn((..._args: any[]) => MOCK_DB),
	close: fn(),
	on: fn(),
};

jest.mock("mongodb", () => ({
	MongoClient: jest.fn((..._args: any[]) => MOCK_MONGO_CLIENT),
}));

const MOCK_BROKER_MESSAGE_INSTANCE = {
	subscribe: fn(),
	stop: fn(),
};

jest.mock("@trading-model/messaging-client/create-message-manager", () => ({
	busJournalFromEnv: jest.fn(() => ({})),
}));

jest.mock("@trading-model/messaging-client", () => {
	return {
		__esModule: true,
		default: fn()
			.mockImplementation(() => MOCK_BROKER_MESSAGE_INSTANCE),
	};
});

import "../../../src/application/index";

jest.setTimeout(30000);

describe("Audit Logger entry point (index.ts)", () => {
	it("starts, then stops and releases every resource once", async () => {
		expect(await capturedOptions.createServer()).toBe(MOCK_HTTP_SERVER);
		capturedOptions.onStart();
		await capturedOptions.onStop();
		await capturedOptions.onStop();

		expect(MOCK_BROKER_MESSAGE_INSTANCE.stop).toHaveBeenCalledTimes(1);
		expect(MOCK_MONGO_CLIENT.close).toHaveBeenCalledTimes(1);
	});

	it("listens while MongoDB is down, answers 503, then serves once it is up", async () => {
		const { createServer } = jest.requireMock(
			"../../../src/application/server"
		) as { createServer: jest.Mock<(...args: any[]) => any> };
		MOCK_MONGO_CLIENT.connect.mockRejectedValueOnce(new Error("ECONNREFUSED"));
		createServer.mockClear();
		jest.useFakeTimers();

		await capturedOptions.createServer();
		const [repo, mongoManager, isReady] = createServer.mock.calls[0];
		expect(mongoManager.isConnected()).toBe(false);
		expect(isReady()).toBe(false);
		expect(() => repo.findById("m1")).toThrow(/not ready/);

		await jest.advanceTimersByTimeAsync(3000);
		jest.useRealTimers();
		expect(mongoManager.isConnected()).toBe(true);
		expect(isReady()).toBe(true);
		expect(MOCK_AUDIT_REPOSITORY_INSTANCE.warmStats).toHaveBeenCalled();
		repo.findById("m1");
		expect(MOCK_AUDIT_REPOSITORY_INSTANCE.findById).toHaveBeenCalledWith("m1");
		capturedOptions.onStart();
		await capturedOptions.onStop();
	});
});
