import { runJob } from "@trading-model/runtime-http/correlation-id";
import { logger } from "@trading-model/runtime-http/logger";
import cron from "node-cron";
import { cronMaxGapMs } from "../../../domain/cron-period";

export interface NoOverlapTask {
	stop(): Promise<void>;
}

/** A run is abandoned after this many periods of its schedule (the staleness bound of a source). */
const DEADLINE_PERIODS = 3;

/**
 * Runs `run` (as the root span `name`) on the cron `schedule` (UTC). A tick that finds the
 * previous run still in progress is skipped and reported through `onSkip`.
 * A run still going after 3 periods of the schedule is abandoned: its `signal` fires and the
 * next tick starts a new run (a non-numeric schedule has no deadline).
 * `stop()` stops scheduling, aborts the `signal` given to `run` (which must stop
 * starting work once it fires), then waits for the run in progress.
 */
export function scheduleNoOverlap(
	name: string,
	schedule: string,
	run: (signal: AbortSignal) => Promise<void>,
	onSkip: () => void
): NoOverlapTask {
	const gap = cronMaxGapMs(schedule);
	let running: Promise<void> | undefined;
	let abort: AbortController | undefined;
	const task = cron.schedule(
		schedule,
		async () => {
			if (running !== undefined) {
				onSkip();
				return;
			}
			const current = new AbortController();
			abort = current;
			const timer =
				gap === undefined
					? undefined
					: setTimeout(() => {
							logger.error("Run exceeded its deadline: abandoned", { name });
							current.abort();
							running = undefined;
						}, DEADLINE_PERIODS * gap);
			const mine: Promise<void> = runJob(name, () =>
				run(current.signal)
			).finally(() => {
				clearTimeout(timer);
				if (running === mine) {
					running = undefined;
				}
			});
			running = mine;
			await mine;
		},
		{ timezone: "Etc/UTC" }
	);
	return {
		async stop() {
			await task.stop();
			abort?.abort();
			await running;
		},
	};
}
