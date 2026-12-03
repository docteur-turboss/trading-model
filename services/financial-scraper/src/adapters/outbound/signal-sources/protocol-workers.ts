import type { ProtocolWorker } from "../../../domain/ports/signal-source.port";
import type { Protocol, Source } from "../../../domain/signals";
import { createRestApiWorker } from "./rest-api.worker";

/**
 * One worker per protocol (§1.3), each sending `userAgent` to the sources and
 * keeping one validator per request of `sources`.
 */
export function createProtocolWorkers(
	userAgent: string,
	sources: readonly Source[]
): Record<Protocol, ProtocolWorker> {
	const total = sources.flatMap((source) => source.requests).length;
	return { rest_api: createRestApiWorker(userAgent, total) };
}
