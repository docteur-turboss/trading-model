import Redis from "ioredis";
import { createSentinel } from "../../src/redis-connection-manager";

// createSentinel retires the failover detector through ioredis private fields
// with optional chaining: a rename in an ioredis update would turn that fix
// into a silent no-op. This spec breaks instead.
describe("ioredis Sentinel internals used by createSentinel", () => {
	it("exposes connector.failoverDetector with cleanup()", () => {
		const client = new Redis({
			sentinels: [{ host: "127.0.0.1", port: 26379 }],
			name: "mymaster",
			lazyConnect: true,
		});
		const connector = (client as unknown as { connector?: object }).connector;
		expect(connector).toBeDefined();
		expect(connector).toHaveProperty("failoverDetector", null);
		const { FailoverDetector } = jest.requireActual(
			"ioredis/built/connectors/SentinelConnector/FailoverDetector"
		);
		expect(typeof FailoverDetector.prototype.cleanup).toBe("function");
		client.disconnect();
	});

	it("keeps no timed-out command queued while no sentinel answers", async () => {
		const lost = createSentinel({
			sentinels: [{ host: "127.0.0.1" as never, port: 1 as never }],
			name: "mymaster",
		});
		try {
			await expect(lost.get("a")).rejects.toThrow("timed out");
			const next = lost.get("b");

			expect(lost).toHaveProperty("offlineQueue.length", 1);
			await expect(next).rejects.toThrow("timed out");
		} finally {
			lost.disconnect();
		}
	}, 20_000);
});
