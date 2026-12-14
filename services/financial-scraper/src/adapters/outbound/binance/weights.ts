export const BINANCE_WEIGHTS = {
	depth: (limit = 100): number => {
		if (limit <= 100) {
			return 5;
		}
		if (limit <= 500) {
			return 25;
		}
		return limit <= 1000 ? 50 : 250;
	},
	candlesticks: (): number => 2,
	aggTrades: (): number => 4,
	/** 0 symbols asks for all of them. */
	change24hrStats: (symbolLength: number): number => {
		if (symbolLength === 0 || symbolLength > 100) {
			return 80;
		}
		return symbolLength <= 20 ? 2 : 40;
	},
};
