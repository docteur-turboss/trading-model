import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { URLString } from "@trading-model/primitives/primitives";
import { MongoClient } from "mongodb";
import { MongoConnectionManager } from "../../src/mongo-connection-manager";

interface MockClient {
	connect: jest.Mock<() => Promise<void>>;
	close: jest.Mock<() => Promise<void>>;
	db: jest.Mock<(name: string) => object>;
	on: jest.Mock<(event: string, handler: (arg: unknown) => void) => void>;
	triggerEvent(event: string, arg?: unknown): void;
}

jest.mock("mongodb", () => ({
	MongoClient: jest.fn<(...args: any[]) => any>(),
}));

const MockMongoClient = MongoClient as unknown as jest.Mock<
	(...args: any[]) => any
>;

let mockClient: MockClient;

function createMockClient(): MockClient {
	const eventHandlers: Record<string, (arg: unknown) => void> = {};
	return {
		connect: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
		close: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
		db: jest.fn<(name: string) => object>().mockImplementation(() => ({})),
		on: jest
			.fn<(event: string, handler: (arg: unknown) => void) => void>()
			.mockImplementation((event, handler) => {
				eventHandlers[event] = handler;
			}),
		triggerEvent(event: string, arg?: unknown) {
			eventHandlers[event]?.(arg);
		},
	};
}

const manager = () =>
	new MongoConnectionManager({
		uri: URLString.of("mongodb://localhost:27017"),
		dbName: "test",
	});

describe("MongoConnectionManager", () => {
	beforeEach(() => {
		MockMongoClient.mockClear();
		mockClient = createMockClient();
		MockMongoClient.mockReturnValue(mockClient);
	});

	it("should hand the credentials to the driver, not through the URI", async () => {
		const auth = { username: "audit-logger", password: "pw" };
		await new MongoConnectionManager({
			uri: "mongodb://localhost:27017/?authSource=admin",
			auth,
			dbName: "test",
		}).getConnection();
		expect(MockMongoClient.mock.calls[0][1]).toMatchObject({ auth });
		await manager().getConnection();
		expect(MockMongoClient.mock.calls[1][1]).not.toHaveProperty("auth");
	});

	it("should size the pool from the config, then MONGO_POOL_SIZE, then 50", async () => {
		const original = process.env.MONGO_POOL_SIZE;
		process.env.MONGO_POOL_SIZE = "10";
		const config = { uri: "mongodb://m", dbName: "test" };
		await new MongoConnectionManager({
			...config,
			poolSize: 25,
			minPoolSize: 5,
		}).getConnection();
		await manager().getConnection();
		delete process.env.MONGO_POOL_SIZE;
		await manager().getConnection();
		process.env.MONGO_POOL_SIZE = original;
		expect(
			MockMongoClient.mock.calls.map(([, o]) => [o.maxPoolSize, o.minPoolSize])
		).toEqual([
			[25, 5],
			[10, 2],
			[50, 2],
		]);
	});

	it("should not cache a failed connection: the next call retries", async () => {
		mockClient.connect.mockRejectedValueOnce(new Error("down"));
		const mgr = new MongoConnectionManager({
			uri: "mongodb://m",
			dbName: "test",
			maxRetries: 1,
		});
		await expect(mgr.getConnection()).rejects.toThrow("down");
		await expect(mgr.getConnection()).resolves.toBe(mockClient);
	});

	// The real driver behaviour is in tests/db/mongo-outage.db.spec.ts.
	it("should follow the data-bearing servers of the monitored topology", async () => {
		const mgr = manager();
		await mgr.getConnection();
		expect(mgr.isConnected()).toBe(true);

		mockClient.triggerEvent("topologyDescriptionChanged", {
			newDescription: { hasDataBearingServers: false },
		});
		expect(mgr.isConnected()).toBe(false);

		mockClient.triggerEvent("topologyDescriptionChanged", {
			newDescription: { hasDataBearingServers: true },
		});
		expect(mgr.isConnected()).toBe(true);
	});

	it("getDb should open the configured dbName once and cache it", async () => {
		const mgr = manager();
		const db = await mgr.getDb();

		expect(db).toEqual({});
		await expect(mgr.getDb()).resolves.toBe(db);
		expect(mockClient.db).toHaveBeenCalledTimes(1);
		expect(mockClient.db).toHaveBeenCalledWith("test");
		expect(MockMongoClient).toHaveBeenCalledTimes(1);
	});

	it.each([
		["closes", undefined],
		["drops after a failed close", new Error("gone")],
	])("close %s and the next getDb reconnects", async (_case, error) => {
		const mgr = manager();
		const db1 = await mgr.getDb();
		if (error) {
			mockClient.close.mockRejectedValueOnce(error);
		}

		await mgr.close();
		expect(mockClient.close).toHaveBeenCalledTimes(1);
		expect(mgr.isConnected()).toBe(false);

		const db2 = await mgr.getDb();
		expect(db1).not.toBe(db2);
	});
});
