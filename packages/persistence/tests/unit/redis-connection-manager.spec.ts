import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@jest/globals";
import Redis from "ioredis";
import {
	BASE_RETRY_STRATEGY,
	createFromUrl,
	createRedisClient,
	createSentinel,
	SENTINEL_RETRY_STRATEGY,
} from "../../src/redis-connection-manager";

jest.mock("ioredis", () => {
	class MockRedis {
		sendCommand(): void {}
		duplicate(): void {}

		static lastOptions: Record<string, unknown> | undefined;

		readonly listeners: Record<string, () => void> = {};

		constructor(
			options?: Record<string, unknown> | string,
			urlOptions?: Record<string, unknown>
		) {
			MockRedis.lastOptions =
				urlOptions ?? (options as Record<string, unknown>);
		}

		on(event: string, listener: () => void): this {
			this.listeners[event] = listener;
			return this;
		}
	}

	return {
		__esModule: true,
		default: MockRedis,
		Redis: MockRedis,
	};
});

const lastOptions = () =>
	(Redis as unknown as { lastOptions: Record<string, any> }).lastOptions;
const URL = "redis://localhost:6379" as never;
const sentinel = (port = 26379) => ({
	sentinels: [{ host: "127.0.0.1" as never, port: port as never }],
	name: "mymaster",
});

describe("BASE_RETRY_STRATEGY", () => {
	it("should return backoff within bounds", () => {
		expect(BASE_RETRY_STRATEGY(1)).toBe(200);
		expect(BASE_RETRY_STRATEGY(10)).toBe(2000);
		expect(BASE_RETRY_STRATEGY(20)).toBe(4000);
	});

	it("should never give up and cap the delay at 5 s", () => {
		expect(BASE_RETRY_STRATEGY(21)).toBe(4200);
		expect(BASE_RETRY_STRATEGY(1000)).toBe(5000);
	});
});

describe("SENTINEL_RETRY_STRATEGY", () => {
	it("caps at 1 s and never gives up", () => {
		expect(SENTINEL_RETRY_STRATEGY(1)).toBe(200);
		expect(SENTINEL_RETRY_STRATEGY(100)).toBe(1000);
	});
});

describe("createFromUrl", () => {
	it("should create a lazy client and merge extra options", () => {
		const client = createFromUrl(URL, { maxRetriesPerRequest: 3 });
		expect(client).toBeInstanceOf(Redis);
		expect(lastOptions()).toMatchObject({
			lazyConnect: true,
			retryStrategy: BASE_RETRY_STRATEGY,
			maxRetriesPerRequest: 3,
		});
	});
});

describe("command deadline", () => {
	it.each([
		["url", () => createFromUrl(URL)],
		["sentinel", () => createSentinel(sentinel())],
	])("should bound commands and retries in %s mode", (_mode, build) => {
		build();
		const options = lastOptions();
		expect(options.connectTimeout).toBe(2000);
		expect(options.commandTimeout).toBe(2000);
		expect(options.maxRetriesPerRequest).toBe(5);
	});
});

describe("createSentinel", () => {
	it("should retire the failover detector when the connection closes", () => {
		const client = createSentinel(sentinel()) as unknown as {
			connector?: {
				failoverDetector: {
					cleanup: jest.Mock<(...args: any[]) => any>;
				} | null;
			};
			listeners: Record<string, () => void>;
		};
		const cleanup = jest.fn();

		// Before the first connection there is no detector to retire.
		client.listeners.close();
		client.connector = { failoverDetector: { cleanup } };
		client.listeners.close();

		expect(cleanup).toHaveBeenCalledTimes(1);
	});
});

describe("createSentinel with TLS", () => {
	it("should pass the CA and server name to the nodes and the sentinels", () => {
		const dir = mkdtempSync(join(tmpdir(), "redis-tls-"));
		const caPath = join(dir, "ca.crt");
		writeFileSync(caPath, "PEM");
		createSentinel({
			...sentinel(26380),
			tls: { caPath, servername: "redis" },
		});
		const options = lastOptions();
		expect(options.enableTLSForSentinelMode).toBe(true);
		for (const tls of [options.tls, options.sentinelTLS]) {
			expect(tls.servername).toBe("redis");
			expect(tls.ca.toString()).toBe("PEM");
		}
		expect(options.natMap("10.0.0.5:6379")).toEqual({
			host: "10.0.0.5",
			port: 6380,
		});
		expect(options.natMap("10.0.0.5:6380")).toBeUndefined();
	});
});

describe("createRedisClient", () => {
	it("should build a client in both modes, which survives error events", () => {
		const single = createRedisClient({ mode: "single", url: URL });
		const config = { mode: "sentinel", config: sentinel() } as const;
		expect(createRedisClient(config)).toBeInstanceOf(Redis);
		const { listeners } = single as unknown as {
			listeners: Record<string, (err: Error) => void>;
		};
		expect(() => listeners.error(new Error("boom"))).not.toThrow();
	});
});
