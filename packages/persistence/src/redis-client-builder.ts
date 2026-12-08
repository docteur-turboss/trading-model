import { normalizeError } from "@trading-model/contracts/errors";
import { getLogger } from "@trading-model/contracts/logger-registry";
import type Redis from "ioredis";

export function withErrorLogging(client: Redis): Redis {
	client.on("error", (err: Error) => {
		getLogger().error("Redis connection error", {
			error: normalizeError(err),
		});
	});
	return client;
}
