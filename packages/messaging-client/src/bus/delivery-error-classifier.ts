import type {
	PositiveInt,
	SequenceNumber,
} from "@trading-model/primitives/primitives";
import { isDeadLetterError, isUnavailableError } from "../shared/errors";

export enum DlqReason {
	NoReason = "NO_REASON",
	MaxRetriesExceeded = "MAX_RETRIES_EXCEEDED",
	/** The subscriber refused the message itself: no retry can succeed. */
	RejectedBySubscriber = "REJECTED_BY_SUBSCRIBER",
}

/** The reason to dead-letter a failed delivery, or `undefined` to retry it after the backoff. */
export function classifyDeliveryError(
	err: unknown,
	deliveryAttempt: SequenceNumber
): string | undefined {
	if (isDeadLetterError(err)) {
		return err.reason ?? DlqReason.NoReason;
	}
	if (isUnavailableError(err)) {
		return undefined;
	}
	if (deliveryAttempt >= MAX_RETRIES) {
		return DlqReason.MaxRetriesExceeded;
	}
	return undefined;
}

/** Delivery attempts of an at-least-once message before it is dead-lettered. */
export const MAX_RETRIES = 10 as PositiveInt;
