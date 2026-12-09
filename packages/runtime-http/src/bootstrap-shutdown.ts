import { normalizeError } from "@trading-model/contracts/errors";
import { getLogger } from "@trading-model/contracts/logger-registry";
import { withTimeout } from "@trading-model/contracts/retry";
import { DurationMs } from "@trading-model/primitives/primitives";
import type { HttpServer } from "./shared/server-types";

export interface BootstrapOptions {
	name: string;
	createServer: () => HttpServer | Promise<HttpServer>;
	onStart?: () => void | Promise<void>;
	onStop?: () => void | Promise<void>;
	shutdown?: GracefulShutdownOptions;
}

/** Graceful shutdown (SIGTERM, SIGINT). */
interface GracefulShutdownOptions {
	/** How long `onStop` may take; past it the shutdown exits 1 (default 3 s). */
	onStopTimeoutMs?: DurationMs;
	/**
	 * Whole shutdown (close + onStop): past it, forced exit 1
	 * (default 8 s). Keep it, plus the 5 s forced-exit delay, under the grace.
	 */
	deadlineMs?: DurationMs;
}

/** Runs `fn` now (a sync throw included), logs its failure as a warning, never rethrows. Resolves false on failure. */
function _warnOnFailure(
	fn: (() => unknown) | undefined,
	message: string
): Promise<boolean> {
	// The executor runs synchronously: `fn` starts before this returns.
	return new Promise((resolve) => resolve(fn?.())).then(
		() => true,
		(err) => {
			getLogger().warn(message, { context: { err: normalizeError(err) } });
			return false;
		}
	);
}

/** Options whose onStop already started: it runs once, whichever path shuts down. */
const onStopStarted = new WeakSet<BootstrapOptions>();

function _onStopOnce(options: BootstrapOptions): (() => unknown) | undefined {
	const onStop = options.onStop;
	if (!onStop || onStopStarted.has(options)) {
		return undefined;
	}
	onStopStarted.add(options);
	return onStop;
}

/** How long in-flight requests may take to finish. */
const CLOSE_TIMEOUT_MS = DurationMs.of(5000);
/** Server close (5 s) + onStop (3 s) stay below the shortest grace, 10 s (edge-proxy). */
const DEFAULT_ON_STOP_TIMEOUT_MS = DurationMs.of(3000);
/** Whole shutdown for a service without its own budget. */
const DEFAULT_DEADLINE_MS = DurationMs.of(8000);

/** Grace left to onStop and the server close; below the shortest terminationGracePeriodSeconds (10 s, edge-proxy). */
const HARD_EXIT_DELAY_MS = 5000;

export function hardShutdown(
	code: number,
	server: HttpServer | null,
	options: BootstrapOptions
): void {
	void _warnOnFailure(
		server ? () => server.close() : undefined,
		"Server close during forced shutdown failed"
	);
	void _warnOnFailure(
		_onStopOnce(options),
		"onStop callback failed during forced shutdown"
	);
	getLogger().warn("Forced shutdown", { context: { exitCode: code } });
	process.exitCode = code;
	setTimeout(() => process.exit(code), HARD_EXIT_DELAY_MS).unref();
}

export async function gracefulShutdown(
	signal: string,
	server: HttpServer | null,
	options: BootstrapOptions
): Promise<void> {
	getLogger().warn("Shutdown signal received", { context: { signal } });
	// Whole-shutdown deadline: a close or onStop that never settles must not end in SIGKILL.
	const deadline = setTimeout(
		() => hardShutdown(1, server, options),
		options.shutdown?.deadlineMs ?? DEFAULT_DEADLINE_MS
	);
	deadline.unref();
	// A close that fails or times out must not take the onStop budget away.
	const closed = await _warnOnFailure(
		server
			? async () => {
					await withTimeout(
						server.close(),
						CLOSE_TIMEOUT_MS,
						"Server close timed out"
					);
					getLogger().info("HTTP server closed");
				}
			: undefined,
		"Server close failed during graceful shutdown"
	);
	const onStop = _onStopOnce(options);
	const stopped = await _warnOnFailure(
		onStop &&
			(() =>
				withTimeout(
					Promise.resolve().then(onStop),
					options.shutdown?.onStopTimeoutMs ?? DEFAULT_ON_STOP_TIMEOUT_MS,
					"onStop timed out"
				)),
		"onStop callback failed during graceful shutdown"
	);
	clearTimeout(deadline);
	// A failed close cut requests, a failed onStop left resources open: exit 1, not 0.
	const clean = closed && stopped;
	if (clean) {
		getLogger().info("Shutdown completed gracefully");
	}
	process.exit(clean ? 0 : 1);
}
