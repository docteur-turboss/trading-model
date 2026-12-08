export type ApiWeight = number & { readonly brand: "ApiWeight" };

/** Binance API weight values per endpoint, used for rate-limit token accounting. */
export const BINANCE_WEIGHTS = {
	depth: (limit = 100): ApiWeight => {
		if (limit <= 100) {
			return 5 as ApiWeight;
		}
		if (limit <= 500) {
			return 25 as ApiWeight;
		}
		return (limit <= 1000 ? 50 : 250) as ApiWeight;
	},
	candlesticks: (): ApiWeight => 2 as ApiWeight,
	/** 0 symbols asks for all of them. */
	change24hrStats: (symbolLength: number): ApiWeight => {
		if (symbolLength === 0 || symbolLength > 100) {
			return 80 as ApiWeight;
		}
		return (symbolLength <= 20 ? 2 : 40) as ApiWeight;
	},
};
