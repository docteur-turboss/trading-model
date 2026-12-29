/** A computation that pauses every {@link SLICE_BARS} bars: `drain` runs it at once, `yielding` between event-loop turns. */
export type Sliced<Result> = Generator<void, Result>;

/** Bars played between two pauses: a slice stays short even on a throttled CPU. */
export const SLICE_BARS = 256;

/** Runs a sliced computation to its end without pausing. */
export function drain<Result>(run: Sliced<Result>): Result {
	let step = run.next();
	while (!step.done) {
		step = run.next();
	}
	return step.value;
}

/** Runs a sliced computation, ceding the event loop at each pause; `signal` stops it at the next one. */
export async function yielding<Result>(
	run: Sliced<Result>,
	signal?: AbortSignal
): Promise<Result> {
	let step = run.next();
	while (!step.done) {
		signal?.throwIfAborted();
		await new Promise<void>((resolve) => setImmediate(resolve));
		step = run.next();
	}
	return step.value;
}
