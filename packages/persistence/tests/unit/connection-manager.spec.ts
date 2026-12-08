import { describe, expect, it, jest } from "@jest/globals";
import {
	ConnectionManager,
	DEFAULT_CONNECTION_OPTIONS,
} from "../../src/connection-manager";

function setup(maxRetries?: number) {
	const connect = jest.fn<() => Promise<string>>().mockResolvedValue("conn");
	const disconnect = jest
		.fn<(conn: string) => Promise<void>>()
		.mockResolvedValue(undefined);
	const cm = new ConnectionManager<string>(
		connect,
		disconnect,
		maxRetries === undefined ? undefined : { maxRetries }
	);
	return { cm, connect, disconnect };
}

describe("ConnectionManager", () => {
	it("should have default options", () => {
		expect(DEFAULT_CONNECTION_OPTIONS).toMatchObject({
			maxRetries: 10,
			baseDelayMs: 1000,
			maxDelayMs: 30000,
		});
	});

	it("should call connectFn once and cache the connection", async () => {
		const { cm, connect } = setup();
		expect(cm.isConnected()).toBe(false);

		await expect(cm.getConnection()).resolves.toBe("conn");
		await expect(cm.getConnection()).resolves.toBe("conn");

		expect(cm.isConnected()).toBe(true);
		expect(connect).toHaveBeenCalledTimes(1);
	});

	it("should not cache a failed connection: the next call retries", async () => {
		const { cm, connect } = setup(1);
		connect.mockRejectedValueOnce(new Error("down"));
		await expect(cm.getConnection()).rejects.toThrow("down");
		await expect(cm.getConnection()).resolves.toBe("conn");
	});

	it.each(["resetState", "close"] as const)(
		"should disconnect on %s",
		async (method) => {
			const { cm, disconnect } = setup();
			await cm.getConnection();
			await cm[method]();
			expect(disconnect).toHaveBeenCalledWith("conn");
			expect(cm.isConnected()).toBe(false);
		}
	);
});
