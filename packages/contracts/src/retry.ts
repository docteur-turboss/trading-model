import type { DurationMs } from "@trading-model/primitives/primitives";

export function withTimeout<TResult>(
	promise: Promise<TResult>,
	timeoutMs: DurationMs,
	timeoutMessage = "Operation timed out"
): Promise<TResult> {
	let timer: NodeJS.Timeout;
	return Promise.race([
		promise,
		new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
			timer.unref();
		}),
	]).finally(() => clearTimeout(timer));
}
