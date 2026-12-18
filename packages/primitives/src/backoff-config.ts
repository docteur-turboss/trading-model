import { DurationMs } from "./primitives/numbers";

export interface BackoffConfig {
	baseDelayMs: DurationMs;
	maxDelayMs: DurationMs;
}

/** Proportional jitter: delay = min(maxDelayMs, backoff * (1 + u)), u uniform in [-0.2, 0.2). Replicas retrying after a shared outage spread out. */
export function computeExponentialBackoffWithJitter(
	attempt: number,
	options: BackoffConfig
): DurationMs {
	const { baseDelayMs, maxDelayMs } = options;
	const delay = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
	return DurationMs.of(
		Math.min(delay * (1 + (Math.random() * 0.4 - 0.2)), maxDelayMs)
	);
}
