import type { DateRange } from "./date-range";
import type { Limit } from "./primitives/numbers";

/** Page limit and optional date range of the audit queries. */
export interface QueryEnvelope {
	limit?: Limit;
	dateRange?: DateRange;
}
