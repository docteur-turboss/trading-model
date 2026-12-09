import { KEY_PART } from "@trading-model/model-runtime/model-manifest";

/** A model the owner promoted by hand (ADR-0049 §1.4, ADR-0087 §2). */
export interface PromotedModel {
	symbol: string;
	version: string;
}

/**
 * Parses `PROMOTED_MODELS` (`BTCUSDT@v1,ETHUSDT@v3`); throws on a malformed
 * entry or two versions of one symbol (one model decides per symbol).
 */
export function parsePromoted(list: string): PromotedModel[] {
	const models = list
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean)
		.map((entry) => {
			const [symbol, version, ...rest] = entry.split("@");
			if (rest.length > 0) {
				throw new Error(`Invalid PROMOTED_MODELS entry "${entry}"`);
			}
			return {
				symbol: KEY_PART.parse(symbol),
				version: KEY_PART.parse(version),
			};
		});
	if (new Set(models.map((model) => model.symbol)).size !== models.length) {
		throw new Error("PROMOTED_MODELS lists a symbol twice");
	}
	return models;
}

/** Per-order caps of risk-execution (ADR-0064 §2), read from the same limits. */
export interface OrderLimits {
	orderNotionalPct: number;
	priceBandPct: number;
	maxQuantity: Readonly<Record<string, number>>;
}

/**
 * One identifier per symbol and bar, whatever the version: risk-execution takes one order per identifier
 * (ADR-0087 §5). The first slice of a gap keeps it, the next ones add their rank.
 */
export const decisionId = (symbol: string, barTimestamp: number, slice = 0) =>
	slice === 0
		? `${symbol}:${barTimestamp}`
		: `${symbol}:${barTimestamp}:${slice}`;

/** Per-order caps from risk-execution's `RISK_LIMITS_JSON` and `RISK_INSTRUMENTS`; its defaults when a limit is not overridden. */
export function orderLimitsFromEnv(env: {
	RISK_LIMITS_JSON: string;
	RISK_INSTRUMENTS: string;
}): OrderLimits {
	const limits = JSON.parse(env.RISK_LIMITS_JSON);
	const instruments: Record<string, { maxQuantity: number }> = JSON.parse(
		env.RISK_INSTRUMENTS
	);
	return {
		orderNotionalPct: limits.orderNotionalPct ?? 0.05,
		priceBandPct: limits.priceBandPct ?? 0.01,
		maxQuantity: Object.fromEntries(
			Object.entries(instruments).map(([symbol, { maxQuantity }]) => [
				symbol,
				maxQuantity,
			])
		),
	};
}
