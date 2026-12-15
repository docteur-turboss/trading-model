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
const MOCK_PING_END = jest.fn(async () => undefined);
const MOCK_PING_POOL = { end: MOCK_PING_END };
const MOCK_PING = jest.fn<(...args: any[]) => any>();
const MOCK_CREATE_POOL = jest
	.fn<(...args: any[]) => any>()
	.mockReturnValue(MOCK_POOL);

jest.mock("mysql2", () => ({
	createPool: MOCK_CREATE_POOL,
}));
jest.mock("@trading-model/persistence/mysql-ping", () => ({
	createPingPool: jest.fn(() => MOCK_PING_POOL),
	pingDatabase: MOCK_PING,
}));

import { closeDatabase, DATABASE, pingDatabase } from "../../../src/config/db";

describe("config/db", () => {
	it("should bound the connect, the SELECTs and the wait for a connection", () => {
		expect(MOCK_CREATE_POOL).toHaveBeenCalledWith(
			expect.objectContaining({ connectionLimit: 10, connectTimeout: 10_000 })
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

	it("should ping on its own pool, outside the query pool, and close it", async () => {
		await pingDatabase();
		expect(MOCK_PING).toHaveBeenCalledWith(MOCK_PING_POOL, 1_500);
		expect(NEVER_ANSWERS).not.toHaveBeenCalledTimes(2);

		Object.assign(MOCK_POOL, { promise: () => ({ end: jest.fn() }) });
		await closeDatabase();
		expect(MOCK_PING_END).toHaveBeenCalled();
	});
});
