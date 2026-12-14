import {
	Cash,
	DecimalPrecision,
	Percentage,
	Price,
} from "@trading-model/primitives/primitives";

/**
 * Default exposure cap (ADR-0025): the position is worth at most 10 % of the
 * initial cash, the global cap of risk-limits-policy.md §3.1. Written in the
 * model manifest.
 */
export const DEFAULT_MAX_EXPOSURE_FRACTION = 0.1;

/** Binance spot taker fee, default of the simulator and of the paper broker. */
export const DEFAULT_FEE_RATE = 0.001;
/** Half-spread + slippage (ADR-0066), same two users. */
export const DEFAULT_EXECUTION_COST_RATE = 0.0005;

/** ADR-0076 §8: yearly cost of borrowed cash and of short positions. */
export const FINANCING_RATE_PER_YEAR = 0.1;

export interface WalletConfigParams {
	initialCash: Cash;
	initialPrice: Price;
	feeRate: Percentage;
	/**
	 * Half-spread + slippage as a fraction of the fill price: a buy pays
	 * `price × (1 + rate)`, a sale receives `price × (1 − rate)`.
	 */
	executionCostRate: Percentage;
	/** Max position value (at the current price) as a fraction of `initialCash`. */
	maxExposureFraction?: number;
	decimals?: DecimalPrecision;
	/** ADR-0076 §8: borrowing up to this multiple; 1 (default): spot, no borrowing. */
	maxLeverage?: number;
	/** Largest short position value per asset, fraction of `initialCash`; 0 (default): no short. */
	maxHedgeFraction?: number;
}

/** The params with their defaults; throws on an invalid value. */
export function resolveWalletConfig(
	params: WalletConfigParams
): Required<WalletConfigParams> {
	const config = {
		initialCash: Cash.of(params.initialCash),
		initialPrice: Price.of(params.initialPrice),
		feeRate: Percentage.of(params.feeRate),
		executionCostRate: Percentage.of(params.executionCostRate),
		maxExposureFraction:
			params.maxExposureFraction ?? DEFAULT_MAX_EXPOSURE_FRACTION,
		decimals: params.decimals ?? DecimalPrecision.of(8),
		maxLeverage: params.maxLeverage ?? 1,
		maxHedgeFraction: params.maxHedgeFraction ?? 0,
	};
	const { initialPrice, maxExposureFraction, decimals } = config;
	if (!Number.isFinite(initialPrice) || initialPrice <= 0) {
		throw new Error(`Invalid initialPrice: ${initialPrice}`);
	}
	for (const name of ["feeRate", "executionCostRate"] as const) {
		const rate = config[name];
		if (!Number.isFinite(rate) || rate < 0 || rate >= 1) {
			throw new Error(`Invalid ${name}: ${rate}. Must be in [0, 1[`);
		}
	}
	if (!Number.isFinite(maxExposureFraction) || maxExposureFraction <= 0) {
		throw new Error(`Invalid maxExposureFraction: ${maxExposureFraction}`);
	}
	if (!(config.maxLeverage >= 1 && config.maxHedgeFraction >= 0)) {
		throw new Error("Invalid maxLeverage or maxHedgeFraction");
	}
	if (!Number.isInteger(decimals) || decimals < 1 || decimals > 15) {
		throw new Error(
			`Invalid decimals: ${decimals}. Must be an integer in [1, 15]`
		);
	}
	return config;
}
