import type { DateRange } from "./date-range";
import type { Limit, PageNumber } from "./primitives/page-number";

export interface PaginationQuery {
	page?: PageNumber;
	limit?: Limit;
}

/** Common pattern: pagination + optional date range. Used by audit queries and log queries. */
export interface QueryEnvelope extends PaginationQuery {
	dateRange?: DateRange;
}
