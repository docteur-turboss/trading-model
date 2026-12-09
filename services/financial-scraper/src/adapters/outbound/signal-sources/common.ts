import { z } from "zod";

export const DAY_MS = 86_400_000;

/** The `metric` param of the adapters that take it from the request. */
export const MetricParams = z.object({
	metric: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
});
