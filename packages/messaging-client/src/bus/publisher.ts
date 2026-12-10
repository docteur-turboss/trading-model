import { randomUUID } from "node:crypto";
import { getLogger } from "@trading-model/contracts/logger-registry";
import type {
	Message,
	MessageMetadata,
} from "@trading-model/contracts/message-types";
import { MessageId, UnixTimestamp } from "@trading-model/primitives/primitives";
import { messageManagerError } from "../shared/errors";
import { withTraceparent } from "../shared/trace-context";
import { MESSAGES_UNROUTED_TOTAL, PUBLISH_FAILURES_TOTAL } from "./metrics";
import { sanitizePayload } from "./payload-sanitizer";
import type { RedisMessageJournal } from "./redis-journal";

/**
 * Publishes straight into the journal stream of the topic (ADR-0073): no
 * a broker service. Durable once it resolves; a refused `XADD` (Redis full under
 * `noeviction`, too few replicas) rejects, it is never reported as sent.
 */
export async function publishToBus(
	journal: RedisMessageJournal,
	payload: unknown,
	metadata: Omit<MessageMetadata, "emittedAt">
): Promise<void> {
	const traced = withTraceparent(metadata);
	const messageId = traced.messageId ?? MessageId.of(randomUUID());
	const message: Message = {
		metadata: { ...traced, emittedAt: UnixTimestamp.now(), messageId },
		payload: sanitizePayload(payload),
	};
	const { topic } = message.metadata;
	const countFailure = (err: unknown): never => {
		PUBLISH_FAILURES_TOTAL.inc({ topic });
		throw err;
	};
	if (!(await journal.hasSubscribers(topic).catch(countFailure))) {
		if (message.metadata.delivery?.requireSubscriber) {
			throw messageManagerError(
				`No subscriber for topic ${topic}: publish refused, send it again`
			);
		}
		MESSAGES_UNROUTED_TOTAL.inc({ topic });
		getLogger().warn("Message dropped: no subscriber for its topic", {
			context: { topic, messageId },
		});
		return;
	}
	const append = () => journal.append(message, [], undefined, true);
	try {
		await append();
	} catch (err) {
		if (!(err as { waitRefused?: boolean }).waitRefused) {
			countFailure(err);
		}
		getLogger().warn(
			"Journal write refused by WAIT: resending the same messageId",
			{
				context: { topic, messageId },
			}
		);
		// shortcut: one resend; a second refusal rejects to the caller. Consumers deduplicate per process, not across replicas.
		await append().catch(countFailure);
	}
}
