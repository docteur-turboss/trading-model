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

export enum ErrorActionType {
	DLQ = "dlq",
	RETRY = "retry",
}

export type ErrorAction =
	| { action: ErrorActionType.DLQ; reason: string }
	| { action: ErrorActionType.RETRY };

export function classifyDeliveryError(
	err: unknown,
	deliveryAttempt: SequenceNumber,
	{ metadata }: Message
): ErrorAction {
	if (isDeadLetterError(err)) {
		const reason = err.reason ?? DlqReason.NoReason;
		return { action: ErrorActionType.DLQ, reason };
	}

	if (isExpired(metadata)) {
		return { action: ErrorActionType.DLQ, reason: DlqReason.TtlExpired };
	}

	if (deliveryAttempt >= MAX_RETRIES) {
		return {
			action: ErrorActionType.DLQ,
			reason: DlqReason.MaxRetriesExceeded,
		};
	}

	return { action: ErrorActionType.RETRY };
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
