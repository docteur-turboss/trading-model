import type { Message } from "@trading-model/contracts/message-types";
import type {
	PositiveInt,
	SequenceNumber,
} from "@trading-model/primitives/primitives";
import { isDeadLetterError } from "../shared/errors";

export enum DlqReason {
	NoReason = "NO_REASON",
	TtlExpired = "TTL_EXPIRED",
	MaxRetriesExceeded = "MAX_RETRIES_EXCEEDED",
	/** The subscriber refused the message itself: no retry can succeed. */
	RejectedBySubscriber = "REJECTED_BY_SUBSCRIBER",
}

/** The reason to dead-letter a failed delivery, or `undefined` to retry it after the backoff. */
export function classifyDeliveryError(
	err: unknown,
	deliveryAttempt: SequenceNumber,
	{ metadata }: Message
): string | undefined {
	if (isDeadLetterError(err)) {
		return err.reason ?? DlqReason.NoReason;
	}
	if (isExpired(metadata)) {
		return DlqReason.TtlExpired;
	}
	if (deliveryAttempt >= MAX_RETRIES) {
		return DlqReason.MaxRetriesExceeded;
	}
	return undefined;
}

function isExpired({ delivery, emittedAt: at }: Message["metadata"]): boolean {
	const ttl = delivery?.ttl ?? 0;
	const emittedAt = new Date(at ?? 0).getTime();
	if (ttl <= 0 || !(emittedAt > 0)) {
		return false;
	}
	return emittedAt + ttl < Date.now();
}

/** Delivery attempts of an at-least-once message before it is dead-lettered. */
export const MAX_RETRIES = 10 as PositiveInt;
