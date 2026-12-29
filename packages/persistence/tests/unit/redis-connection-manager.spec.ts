import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@jest/globals";
import Redis from "ioredis";
import {
	BASE_RETRY_STRATEGY,
	createFromUrl,
	createRedisClient,
} from "../../src/redis-connection-manager";

jest.mock("ioredis", () => {
	class MockRedis {
		offlineQueue = [
			{ command: { isSettled: true } },
			{ command: { isSettled: false } },
		];
		sendCommand(command: { promise: string }): string {
			return `sent ${command.promise}`;
		}
		duplicate(): MockRedis {
			return new MockRedis();
		}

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

describe("retry strategy", () => {
	it("never gives up, 5 s cap", () => {
		expect([1, 21, 1000].map(BASE_RETRY_STRATEGY)).toEqual([200, 4200, 5000]);
	});
});

describe("createFromUrl", () => {
	it("should create a lazy client, bound commands and merge extra options", () => {
		const client = createFromUrl(URL, { maxRetriesPerRequest: 3 });
		expect(client).toBeInstanceOf(Redis);
		expect(lastOptions()).toMatchObject({
			lazyConnect: true,
			retryStrategy: BASE_RETRY_STRATEGY,
			connectTimeout: 2000,
			commandTimeout: 2000,
			maxRetriesPerRequest: 3,
			enableAutoPipelining: true,
		});
	});
});

describe("createRedisClient", () => {
	it("should pass the ACL user, the CA and the server name", () => {
		const dir = mkdtempSync(join(tmpdir(), "redis-tls-"));
		const caPath = join(dir, "ca.crt");
		writeFileSync(caPath, "PEM");
		createRedisClient({
			url: URL,
			username: "audit-logger",
			password: "pw",
			tls: { caPath, servername: "redis" },
		});
		const options = lastOptions();
		expect(options).toMatchObject({ username: "audit-logger", password: "pw" });
		expect(options.tls.servername).toBe("redis");
		expect(options.tls.ca.toString()).toBe("PEM");
	});

	it("should build a client that survives error events", () => {
		const client = createRedisClient({ url: URL });
		expect(lastOptions().tls).toBeUndefined();
		const { listeners } = client as unknown as {
			listeners: Record<string, (err: Error) => void>;
		};
		expect(() => listeners.error(new Error("boom"))).not.toThrow();
	});
});

describe("expired commands", () => {
	it("are never sent, dropped from the offline queue, also on duplicates", () => {
		const client = createFromUrl(URL) as unknown as {
			sendCommand(command: object): string;
			duplicate(): { sendCommand(command: object): string };
			offlineQueue: unknown[] & { peekFront(): unknown; shift(): unknown };
		};
		const queue = client.offlineQueue;
		Object.assign(queue, {
			peekFront: () => queue[0],
			shift: () => Array.prototype.shift.call(queue),
		});

		expect(client.sendCommand({ isSettled: true, promise: "a" })).toBe("a");
		expect(client.sendCommand({ isSettled: false, promise: "b" })).toBe(
			"sent b"
		);
		expect(queue).toHaveLength(1);
		expect(
			client.duplicate().sendCommand({ isSettled: true, promise: "c" })
		).toBe("c");
	});
});
