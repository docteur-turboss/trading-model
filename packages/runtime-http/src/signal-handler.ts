import { logger } from "./logger";

/** Callback signature for graceful shutdown. */
export type ShutdownHandler = (signal: string) => Promise<void>;

/** Callback signature for forced shutdown. */
export type HardShutdownHandler = (code: number) => void;

/** Removes the registered listeners; null while none are registered. */
let cleanup: (() => void) | null = null;

/** Registers SIGTERM/SIGINT (graceful) and uncaught error (forced) handlers, once per process. */
export function setupProcessHandlers(
	shutdown: ShutdownHandler,
	hardShutdown: HardShutdownHandler
): void {
	if (cleanup) {
		return;
	}
	let shuttingDown = false;
	const onSignal = async (signal: "SIGTERM" | "SIGINT") => {
		if (shuttingDown) {
			logger.warn(`${signal} ignored: shutdown already in progress`);
			return;
		}
		shuttingDown = true;
		logger.warn(`${signal} received`);
		await shutdown(signal);
	};
	const onSigTerm = () => onSignal("SIGTERM");
	const onSigInt = () => onSignal("SIGINT");
	const onUncaughtException = (error: Error) => {
		logger.error("Uncaught exception - exiting", { context: { err: error } });
		hardShutdown(1);
	};
	const onUnhandledRejection = (reason: unknown) => {
		logger.error("Unhandled promise rejection - exiting", {
			context: { reason },
		});
		hardShutdown(1);
	};

	process.on("SIGTERM", onSigTerm);
	process.on("SIGINT", onSigInt);
	process.on("uncaughtException", onUncaughtException);
	process.on("unhandledRejection", onUnhandledRejection);
	cleanup = () => {
		process.removeListener("SIGTERM", onSigTerm);
		process.removeListener("SIGINT", onSigInt);
		process.removeListener("uncaughtException", onUncaughtException);
		process.removeListener("unhandledRejection", onUnhandledRejection);
	};
}

/** Removes the registered process handlers (tests). */
export function removeProcessHandlers(): void {
	cleanup?.();
	cleanup = null;
}
