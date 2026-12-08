import { describe, expect, it, jest } from "@jest/globals";

process.env.TLS_KEY_PATH = "/etc/tls/key.pem";
process.env.TLS_CERT_PATH = "/etc/tls/cert.pem";
process.env.TLS_CA_PATH = "/etc/tls/ca.pem";
process.env.SERVICE_NAME = "financial-scraper";
process.env.INSTANCE_ID = "instance-1";

const NEVER_ANSWERS = jest.fn<(...args: any[]) => any>();
const MOCK_POOL = {
	on: jest.fn<(...args: any[]) => any>(),
	getConnection: NEVER_ANSWERS,
};
const MOCK_PING_CONNECTION = {
	query: jest.fn<(...args: any[]) => any>(),
	release: jest.fn(),
	destroy: jest.fn(),
};
const MOCK_PING_POOL = {
	promise: () => ({
		getConnection: async () => MOCK_PING_CONNECTION,
		end: MOCK_PING_END,
	}),
};
const MOCK_PING_END = jest.fn(async () => undefined);
const MOCK_CREATE_POOL = jest
	.fn<(...args: any[]) => any>()
	.mockReturnValueOnce(MOCK_POOL)
	.mockReturnValue(MOCK_PING_POOL);

jest.mock("mysql2", () => ({
	createPool: MOCK_CREATE_POOL,
}));

jest.mock("ts-sql-query/connections/MySqlConnection", () => ({
	MySqlConnection: class {},
}));

jest.mock("ts-sql-query/queryRunners/MySql2PoolQueryRunner", () => ({
	MySql2PoolQueryRunner: jest.fn<(...args: any[]) => any>(),
}));

import { MySqlConnection } from "ts-sql-query/connections/MySqlConnection";
import {
	closeDatabase,
	createDBConnection,
	DATABASE,
	pingDatabase,
} from "../../../src/config/db";

describe("config/db", () => {
	it("should export the pool it created", () => {
		expect(DATABASE).toBe(MOCK_CREATE_POOL.mock.results[0]?.value);
	});

	it("should create a MySqlConnection", () => {
		expect(createDBConnection()).toBeInstanceOf(MySqlConnection);
	});

	it("should create pool with expected config", () => {
		expect(MOCK_CREATE_POOL).toHaveBeenCalledWith(
			expect.objectContaining({ connectionLimit: 10 })
		);
	});

	it("should bound the connect, the SELECTs and the wait for a connection", () => {
		expect(MOCK_CREATE_POOL).toHaveBeenCalledWith(
			expect.objectContaining({ connectTimeout: 10_000 })
		);
		const query = jest.fn<(...args: any[]) => any>();
		MOCK_POOL.on.mock.calls[0]?.[1]({ query, destroy: jest.fn() });
		expect(query.mock.calls[0]?.[0]).toBe(
			"SET SESSION max_execution_time = 10000"
		);

		jest.useFakeTimers();
		const cb = jest.fn<(...args: any[]) => any>();
		DATABASE.getConnection(cb);
		jest.advanceTimersByTime(10_000);
		jest.useRealTimers();
		expect(cb).toHaveBeenCalledWith(expect.any(Error), undefined);
		const release = jest.fn();
		NEVER_ANSWERS.mock.calls[0]?.[0](null, { release });
		expect(release).toHaveBeenCalled();
		expect(cb).toHaveBeenCalledTimes(1);
	});

	it("should ping on its own connection, drop it on failure and close it", async () => {
		// The query pool never hands out a connection here.
		await pingDatabase();
		expect(MOCK_PING_CONNECTION.release).toHaveBeenCalled();

		MOCK_PING_CONNECTION.query.mockRejectedValueOnce(new Error("ECONNREFUSED"));
		await expect(pingDatabase()).rejects.toThrow("ECONNREFUSED");
		expect(MOCK_PING_CONNECTION.destroy).toHaveBeenCalled();

		Object.assign(MOCK_POOL, { promise: () => ({ end: jest.fn() }) });
		await closeDatabase();
		expect(MOCK_PING_END).toHaveBeenCalled();
	});
});
