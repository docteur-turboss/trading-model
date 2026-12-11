/**
 * Events risk-execution publishes so the audit chain records every order
 * transition and kill switch change with the mode (ADR-0064 §3 "Record").
 */
export enum RiskEvent {
	OrderTransitioned = "risk.order.transitioned",
	KillSwitchEngaged = "risk.kill-switch.engaged",
	KillSwitchRearmed = "risk.kill-switch.rearmed",
}
