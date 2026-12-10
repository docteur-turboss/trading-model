import type { JsonObject } from "@trading-model/primitives/primitives";

/**
 * `contracts` must not depend on `@trading-model/runtime-http`: its logger
 * registers here at import time (`packages/runtime-http/src/logger.ts`), one
 * singleton without a package cycle.
 */
export interface LoggerPort {
	debug(message: string, context?: JsonObject): void;
	info(message: string, context?: JsonObject): void;
	warn(message: string, context?: JsonObject): void;
	error(message: string, context?: JsonObject): void;
}

/** No-op logger: default before the concrete logger is registered, or when none is injected. */
const noop = (): void => undefined;
export const NoopLogger: LoggerPort = {
	debug: noop,
	info: noop,
	warn: noop,
	error: noop,
};

let _logger: LoggerPort = NoopLogger;

export function setLogger(logger: LoggerPort): void {
	_logger = logger;
}

export function getLogger(): LoggerPort {
	return _logger;
}
