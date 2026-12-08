import type { DateRange } from "./date-range";
import type { Limit } from "./primitives/page-number";

/** Page limit and optional date range of the audit queries. */
export interface QueryEnvelope {
	limit?: Limit;
	dateRange?: DateRange;
}
