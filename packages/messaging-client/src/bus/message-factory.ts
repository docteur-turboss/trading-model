import { randomUUID } from "node:crypto";
import type {
	Message,
	MessageMetadata,
} from "@trading-model/contracts/message-types";
import { MessageId, UnixTimestamp } from "@trading-model/primitives/primitives";
import { sanitizePayload } from "./payload-sanitizer";

export function createMessage(
	payload: unknown,
	metadata: Omit<MessageMetadata, "emittedAt">
): Message {
	return {
		metadata: {
			...metadata,
			emittedAt: UnixTimestamp.now(),
			messageId: metadata.messageId ?? MessageId.of(randomUUID()),
		},
		payload: sanitizePayload(payload),
	};
}
