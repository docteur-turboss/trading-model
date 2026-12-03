import { ErrorCode, makeErrorCode } from "@trading-model/contracts/errors";
import { HTTP_STATUS } from "@trading-model/contracts/http-status";

export const agentError = makeErrorCode(
	ErrorCode.Agent,
	HTTP_STATUS.SERVICE_UNAVAILABLE
);
