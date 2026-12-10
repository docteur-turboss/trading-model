import type {
	Limit,
	TradingSymbol,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";
import type { CandleInterval } from "./market-data.types";

export interface SymbolInterval {
	symbol: TradingSymbol;
	interval: CandleInterval;
}

export interface CandlestickQuery extends SymbolInterval {
	limit?: Limit;
	startTime?: UnixTimestamp;
}
