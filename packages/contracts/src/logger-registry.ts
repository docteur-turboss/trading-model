import type { JsonObject } from "@trading-model/primitives/primitives";

/**
 * Minimal logging contract used across `@trading-model/common`.
 *
 * `common` is the base layer and must not depend on `@trading-model/runtime-http`.
 * The concrete logger lives in `@trading-model/runtime-http` and is registered into
 * this module at import time (see `packages/runtime-http/src/logger.ts`),
 * so all consumers keep the same singleton without a package-level cycle.
 */
export interface LoggerPort {
	debug(message: string, context?: JsonObject): void;
	info(message: string, context?: JsonObject): void;
	warn(message: string, context?: JsonObject): void;
	error(message: string, context?: JsonObject): void;
}

/** No-op logger: default before the concrete logger is registered, or when none is injected. */
export const NoopLogger: LoggerPort = {
	debug: () => {
		// Intentional no-op.
	},
	info: () => {
		// Intentional no-op.
	},
	warn: () => {
		// Intentional no-op.
	},
	error: () => {
		// Intentional no-op.
	},
};

let _logger: LoggerPort = NoopLogger;

/** Registers the concrete logger (called by `@trading-model/runtime-http`). */
export function setLogger(logger: LoggerPort): void {
	_logger = logger;
}

/** Returns the registered logger (or a no-op before registration). */
export function getLogger(): LoggerPort {
	return _logger;
}
