import {
	ErrorCode,
	makeErrorCode,
	makeGuard,
} from "@trading-model/contracts/errors";
import { HTTP_STATUS } from "@trading-model/contracts/http-status";

export const messageManagerError = makeErrorCode(
	ErrorCode.MessageManager,
	HTTP_STATUS.SERVICE_UNAVAILABLE
);

export const deadLetterError = makeErrorCode(
	ErrorCode.DeadLetter,
	HTTP_STATUS.SERVICE_UNAVAILABLE
);
export const isDeadLetterError = makeGuard(ErrorCode.DeadLetter);

/** A dependency (database) is down: the delivery is retried without using one of its attempts. */
export const unavailableError = makeErrorCode(
	ErrorCode.Unavailable,
	HTTP_STATUS.SERVICE_UNAVAILABLE
);
export const isUnavailableError = makeGuard(ErrorCode.Unavailable);
