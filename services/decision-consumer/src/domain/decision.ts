import {
	PerOrderLimits,
	worstPriceFactor,
} from "@trading-model/contracts/order-intent";
import { DEFAULT_MAX_EXPOSURE_FRACTION } from "@trading-model/model-runtime/env/wallet-config";
import {
	KEY_PART,
	type ModelManifest,
} from "@trading-model/model-runtime/model-manifest";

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

/**
 * One identifier per symbol and bar, whatever the version: risk-execution takes one order per identifier
 * (ADR-0087 §5). The first slice of a gap keeps it, the next ones add their rank.
 */
export const decisionId = (symbol: string, barTimestamp: number, slice = 0) =>
	slice === 0
		? `${symbol}:${barTimestamp}`
		: `${symbol}:${barTimestamp}:${slice}`;

/** Per-order caps from risk-execution's `RISK_LIMITS_JSON` and `RISK_INSTRUMENTS`, with its defaults and ceilings (throws above one). */
export function orderLimitsFromEnv(env: {
	RISK_LIMITS_JSON: string;
	RISK_INSTRUMENTS: string;
}) {
	const instruments: Record<string, { maxQuantity: number }> = JSON.parse(
		env.RISK_INSTRUMENTS
	);
	return {
		...PerOrderLimits.parse(JSON.parse(env.RISK_LIMITS_JSON)),
		maxQuantity: Object.fromEntries(
			Object.entries(instruments).map(([symbol, { maxQuantity }]) => [
				symbol,
				maxQuantity,
			])
		),
	};
}

/** Smallest order notional, as a fraction of the allocated capital: below it the gap is rounding dust. */
export const MIN_GAP_FRACTION = 0.0001;

export const floor8 = (value: number): number =>
	Math.floor(value * 1e8 + 1e-8) / 1e8;

/** Executed position, and the quantities its open orders may still fill. */
export interface Held {
	quantity: number;
	openBuy: number;
	openSell: number;
}

/**
 * Order quantity bounded by the real position net of open sells (sale) or the room left under the exposure cap,
 * open orders included (buy), 8 decimals.
 * A buy is valued at the worst price risk-execution can check: market up to reference / (1 - band), limit band above it.
 */
export function sized(
	order: { side: string; quantity: number },
	{ quantity: held, openBuy, openSell }: Held,
	price: number,
	manifest: ModelManifest,
	capital: number,
	bandPct: number
): number {
	const cap =
		capital *
		(manifest.riskLimits?.maxExposureFraction ?? DEFAULT_MAX_EXPOSURE_FRACTION);
	const room =
		order.side === "buy"
			? Math.max(
					0,
					cap / (price * worstPriceFactor(bandPct)) - held - openBuy + openSell
				)
			: held - openSell;
	return floor8(Math.min(order.quantity, room));
}

export function holdReason(gap: number, minQuantity: number): string {
	if (gap === 0) {
		return "";
	}
	// 1e-8: the order precision, the only floor of a close (float residue of the ledger).
	return Math.abs(gap) < Math.max(minQuantity, 1e-8)
		? "below-min-gap"
		: "no-room";
}
