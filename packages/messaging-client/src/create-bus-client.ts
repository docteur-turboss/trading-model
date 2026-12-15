import { createRedisClient } from "@trading-model/persistence/redis-connection-manager";
import {
	type RedisEnv,
	redisConnectionFromEnv,
} from "@trading-model/persistence/redis-env";
import { InstanceId } from "@trading-model/primitives/primitives";
import { parseServiceName } from "@trading-model/primitives/service-instance-name";
import { z } from "zod";
import BusClient from "./broker-message";
import { openJournalWriter, RedisMessageJournal } from "./bus/redis-journal";

/** Key prefix of the bus streams, kept from message-manager (ADR-0073: a rename would lose entries). */
export const BUS_KEY_PREFIX = "trading-model:message-manager";

/** Who publishes: `SERVICE_NAME` and `INSTANCE_ID` (a pod name in K8s, `<service>-<n>` in compose). */
export const BusEnvSchema = z.object({
	SERVICE_NAME: z.string().min(1),
	INSTANCE_ID: z.string().min(1),
});

type ServiceEnv = RedisEnv & z.infer<typeof BusEnvSchema>;

/**
 * The bus of a service (ADR-0073): the journal in the shared Redis.
 *
 * @throws when the env carries no Redis settings: the bus has no other transport.
 */
export function busJournalFromEnv(env: RedisEnv): RedisMessageJournal {
	const connection = redisConnectionFromEnv(env);
	if (!connection) {
		throw new Error("REDIS_URL is required by the bus");
	}
	const redis = createRedisClient(connection);
	return new RedisMessageJournal({
		redis,
		openBlockingRedis: () => redis.duplicate(),
		openWriteRedis: () => openJournalWriter(redis),
		keyPrefix: BUS_KEY_PREFIX,
	});
}

/** @param concurrency handlers running at once per topic (BusClient default when omitted). */
export function createServiceBusClient(
	env: ServiceEnv,
	concurrency?: number
): BusClient {
	return new BusClient({
		journal: busJournalFromEnv(env),
		instanceId: InstanceId.of(env.INSTANCE_ID),
		serviceName: parseServiceName(env.SERVICE_NAME),
		concurrency,
	});
}
