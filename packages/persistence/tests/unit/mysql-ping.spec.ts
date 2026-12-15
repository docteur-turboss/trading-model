import { describe, expect, it, jest } from "@jest/globals";

const MOCK_CREATE_POOL = jest.fn<(...args: any[]) => any>();
jest.mock("mysql2/promise", () => ({ createPool: MOCK_CREATE_POOL }));

import { createPingPool, pingDatabase } from "../../src/mysql-ping";

describe("mysql-ping", () => {
	it("should open a pool of one connection bounded by the timeout", () => {
		createPingPool(2000);
		expect(MOCK_CREATE_POOL).toHaveBeenCalledWith(
			expect.objectContaining({ connectionLimit: 1, connectTimeout: 2000 })
		);
	});

	it("should answer while the query pool is saturated, and reject when MySQL is down", async () => {
		const never = jest.fn(() => new Promise(() => undefined));
		const _queryPool = { getConnection: never, query: never };
		const connection = {
			query: jest.fn<(...args: any[]) => any>(),
			release: jest.fn(),
			destroy: jest.fn(),
		};
		const pingPool = { getConnection: async () => connection } as any;

		await expect(pingDatabase(pingPool, 2000)).resolves.toBeUndefined();
		expect(never).not.toHaveBeenCalled();
		expect(connection.release).toHaveBeenCalledTimes(1);

		connection.query.mockRejectedValueOnce(new Error("ECONNREFUSED"));
		await expect(pingDatabase(pingPool, 2000)).rejects.toThrow("ECONNREFUSED");
		expect(connection.destroy).toHaveBeenCalledTimes(1);
	});
});
