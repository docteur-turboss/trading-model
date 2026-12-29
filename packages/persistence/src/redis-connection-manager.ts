import { readFileSync } from "node:fs";
import { normalizeError } from "@trading-model/contracts/errors";
import { getLogger } from "@trading-model/contracts/logger-registry";
import type { URLString } from "@trading-model/primitives/primitives";
import Redis, { type RedisOptions } from "ioredis";
import type { RedisConnectionConfig } from "./redis-env";

/** Reconnects forever (a client in `end` never comes back: issue #1740), backoff capped at 5 s. */
export const BASE_RETRY_STRATEGY = (times: number): number =>
	Math.min(times * 200, 5000);

/** A command fails after this long when Redis is unreachable. `dropExpiredCommands` keeps ioredis from sending it later. */
export const REDIS_COMMAND_TIMEOUT_MS = 2000;

export const BASE_REDIS_OPTIONS: Partial<RedisOptions> = {
	lazyConnect: true,
	retryStrategy: BASE_RETRY_STRATEGY,
	connectTimeout: REDIS_COMMAND_TIMEOUT_MS,
	commandTimeout: REDIS_COMMAND_TIMEOUT_MS,
	maxRetriesPerRequest: 5,
	// Commands of one tick share a round trip; they are queued together, so they expire together (see `dropExpiredCommands`).
	enableAutoPipelining: true,
};

/**
 * ioredis keeps a timed-out command queued and sends it on reconnection, after
 * the caller was told it failed (issue #3607). Skips it there, on duplicates too.
 * `enableOfflineQueue: false` would instead reject the first command of a lazy client.
 * The commands of one pipeline share a deadline: skipping only some would desynchronise the connection.
 */
function dropExpiredCommands(client: Redis): Redis {
	const send = client.sendCommand.bind(client);
	client.sendCommand = (command, stream) => {
		if (command.isSettled) {
			return command.promise;
		}
		const reply = send(command, stream);
		// While no socket is open, ioredis never flushes this queue.
		const { offlineQueue } = client as unknown as {
			offlineQueue: {
				peekFront(): { command: { isSettled: boolean } } | undefined;
				shift(): unknown;
			};
		};
		while (offlineQueue.peekFront()?.command.isSettled) {
			offlineQueue.shift();
		}
		return reply;
	};
	const duplicate = client.duplicate.bind(client);
	client.duplicate = (options) => dropExpiredCommands(duplicate(options));
	client.on("error", (err: Error) => {
		getLogger().error("Redis connection error", { error: normalizeError(err) });
	});
	return client;
}

export function createFromUrl(
	url: URLString,
	extraOptions?: Partial<RedisOptions>
): Redis {
	const client = new Redis(url, {
		...BASE_REDIS_OPTIONS,
		...extraOptions,
	});
	return dropExpiredCommands(client);
}

export function createRedisClient(
	config: RedisConnectionConfig,
	extraOptions?: Partial<RedisOptions>
): Redis {
	return createFromUrl(config.url, {
		username: config.username,
		password: config.password,
		...(config.tls && {
			tls: {
				ca: readFileSync(config.tls.caPath),
				servername: config.tls.servername,
			},
		}),
		...extraOptions,
	});
}
