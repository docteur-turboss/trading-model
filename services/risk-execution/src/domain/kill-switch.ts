/** Reasons the service engages on its own; an operator reason may not take one (it would liquidate or block overrides). */
export const SYSTEM_REASONS: readonly string[] = [
	"daily_loss",
	"daily_loss_symbol",
	"drawdown",
	"cumulative_loss",
	"state_missing",
	"state_unreadable",
	"audit_outbox_overflow",
	"stale_data",
	"rejects",
	"reconciliation",
];

/** True when `reason` may replace the `current` reason of a switch (none engaged, or an override). */
export function engages(
	current: string | null | undefined,
	reason: string
): boolean {
	// drawdown overrides other reasons (re-arm owner-only, policy §4.4); cumulative_loss overrides all and nothing overrides it
	return (
		!current ||
		((reason === "drawdown" || reason === "cumulative_loss") &&
			current !== reason &&
			current !== "cumulative_loss" &&
			current !== "state_unreadable")
	);
}
