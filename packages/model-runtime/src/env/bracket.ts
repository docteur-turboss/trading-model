/** Bracket exits of the simulator (ADR-0096): risk per entry, open-risk cap, target multiple. */
export const BRACKET_RISK_PER_ENTRY = 0.0025;
export const BRACKET_MAX_OPEN_RISK = 0.01;
export const BRACKET_TARGET_MULTIPLE = 2;

/** Stop distance as a fraction of price: at least risk per entry / exposure cap (0.25 % / 10 % = 2.5 %). */
export const minStopFraction = (maxExposureFraction: number): number =>
	BRACKET_RISK_PER_ENTRY / maxExposureFraction;

/** Stop and target prices of a long entry filled at `entry`. */
export function bracketLevels(entry: number, stopFraction: number) {
	const distance = entry * stopFraction;
	return {
		stop: entry - distance,
		target: entry + BRACKET_TARGET_MULTIPLE * distance,
	};
}

/**
 * Units to buy so the stop loses `BRACKET_RISK_PER_ENTRY` of `capital`,
 * cut to what keeps the open risk (`openRisk`, in quote currency) under
 * `BRACKET_MAX_OPEN_RISK` of it. One asset class counts as one position.
 */
export function bracketQuantity(
	capital: number,
	entry: number,
	stopFraction: number,
	openRisk: number
): number {
	const risk = Math.min(
		BRACKET_RISK_PER_ENTRY * capital,
		BRACKET_MAX_OPEN_RISK * capital - openRisk
	);
	return Math.max(0, risk) / (entry * stopFraction);
}
