import { createAppError, ErrorCode } from "@trading-model/contracts/errors";
import {
	HTTP_STATUS,
	type HttpStatusCode,
} from "@trading-model/contracts/http-status";
import { computeExponentialBackoffWithJitter } from "@trading-model/primitives/backoff-config";
import type { PositiveInt } from "@trading-model/primitives/primitives";
import { DurationMs } from "@trading-model/primitives/primitives";

/** Error raised by the HTTP client, with the status code when there is one. */
export type HttpClientError = Error & {
	readonly name: "HttpClientError";
	readonly code: typeof ErrorCode.HttpClient;
	readonly statusCode?: HttpStatusCode;
	readonly cause?: unknown;
	readonly reason?: string;
};

/** Error raised when an HTTP call exceeds its timeout. */
export type HttpClientTimeoutError = Error & {
	readonly name: "HttpClientTimeoutError";
	readonly code: typeof ErrorCode.HttpClientTimeout;
	readonly timeoutMs: number;
	readonly cause?: unknown;
	readonly reason?: string;
};

// The error name is its code: "HttpClientError", "HttpClientTimeoutError".
function _create<TError>(
	code: typeof ErrorCode.HttpClient | typeof ErrorCode.HttpClientTimeout,
	message: string,
	fields: object
): TError {
	// as unknown as: Error subclass assembled with Object.assign
	return Object.assign(createAppError(message, { code }), {
		name: code,
		...fields,
	}) as unknown as TError;
}

function _hasName(err: unknown, name: string): boolean {
	return (
		typeof err === "object" && err !== null && (err as Error).name === name
	);
}

/** Builds an HttpClientError with an optional HTTP status code. */
export function createHttpClientError(
	message: string,
	statusCode?: HttpStatusCode
): HttpClientError {
	return _create(ErrorCode.HttpClient, message, { statusCode });
}

/** Type guard for HttpClientError. */
export function isHttpClientError(err: unknown): err is HttpClientError {
	return _hasName(err, ErrorCode.HttpClient);
}

/** Builds an HttpClientTimeoutError for the given timeout. */
export function createHttpClientTimeoutError(
	message: string,
	timeoutMs: number
): HttpClientTimeoutError {
	return _create(ErrorCode.HttpClientTimeout, message, { timeoutMs });
}

/** Type guard for HttpClientTimeoutError. */
export function isHttpClientTimeoutError(
	err: unknown
): err is HttpClientTimeoutError {
	return _hasName(err, ErrorCode.HttpClientTimeout);
}

// Retry policy of HttpClient.

/** Retries after the first attempt when the caller sets none. */
export const DEFAULT_RETRY_COUNT = 3 as PositiveInt;

/** 5xx. A 429 proves the target answers: it is not retried (Retry-After is not honoured). */
export function isRetryableStatus(code: number): boolean {
	return code >= HTTP_STATUS.INTERNAL_SERVER_ERROR;
}

/** Delay before retry `attempt`: exponential from 200 ms, at most 5 s, with jitter. */
export function computeRetryDelay(attempt: number): DurationMs {
	return computeExponentialBackoffWithJitter(attempt, {
		baseDelayMs: DurationMs.of(200),
		maxDelayMs: DurationMs.of(5000),
	});
}

/** Tells whether a failed outbound call is worth retrying. */
export function shouldRetry(error: Error): boolean {
	return (
		isHttpClientTimeoutError(error) ||
		_isRetryableHttpError(error) ||
		_isSocketError(error)
	);
}

/** The target answered with a non-retryable HTTP status (4xx, 429 included): it is up. */
export function isTargetAnswer(error: Error): boolean {
	return (
		isHttpClientError(error) &&
		error.statusCode !== undefined &&
		!shouldRetry(error)
	);
}

/** The connection was refused: the request was never sent. */
export function isConnectionRefused(error: Error): boolean {
	return error.message.includes("ECONNREFUSED");
}

function _isSocketError(error: Error): boolean {
	return (
		error.message.includes("ECONNRESET") ||
		error.message.includes("ETIMEDOUT") ||
		isConnectionRefused(error)
	);
}

function _isRetryableHttpError(error: Error): boolean {
	return (
		isHttpClientError(error) &&
		error.statusCode !== undefined &&
		isRetryableStatus(error.statusCode)
	);
}
