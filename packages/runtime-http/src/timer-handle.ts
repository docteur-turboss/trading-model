import type { DurationMs } from "@trading-model/primitives/primitives";
import { runJob } from "./correlation-id";

export class TimerHandle {
	private _handle: ReturnType<typeof setInterval> | null = null;

	startInterval(callback: () => void, intervalMs: DurationMs): void {
		this.stop();
		this._handle = setInterval(callback, Number(intervalMs));
		this._handle.unref();
	}

	startTimeout(callback: () => void, delayMs: DurationMs): void {
		this.stop();
		this._handle = setTimeout(callback, Number(delayMs));
		this._handle.unref();
	}

	stop(): void {
		if (this._handle !== null) {
			clearInterval(this._handle);
			this._handle = null;
		}
	}
}

/**
 * Runs `job` as background job `name` every `intervalMs` (also once after
 * `firstDelayMs` when given), one run at a time: a beat that finds
 * a run in flight is skipped. A failed run goes to `onError`, never stops the
 * loop. The returned stop resolves once the run in flight ends.
 */
export function startJobLoop(
	name: string,
	job: () => Promise<unknown>,
	intervalMs: DurationMs,
	onError: (err: unknown) => void,
	firstDelayMs?: DurationMs
): () => Promise<void> {
	let running: Promise<unknown> | undefined;
	const beat = () => {
		// biome-ignore lint/plugin: onError already got the failure, inside the job context
		running ??= runJob(name, job, onError)
			.catch(() => undefined)
			.finally(() => {
				running = undefined;
			});
	};
	const first = new TimerHandle();
	const every = new TimerHandle();
	if (firstDelayMs !== undefined) {
		first.startTimeout(beat, firstDelayMs);
	}
	every.startInterval(beat, intervalMs);
	return async () => {
		first.stop();
		every.stop();
		await running;
	};
}
