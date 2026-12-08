import { describe, expect, it } from "@jest/globals";
import {
	CandleInterval,
	MarketType,
	SourceType,
} from "@trading-model/contracts/market-data.types";

describe("market data enums", () => {
	it.each([
		["MarketType", MarketType.values(), MarketType.Crypto],
		["SourceType", SourceType.values(), SourceType.Binance],
		["CandleInterval", CandleInterval.values(), CandleInterval.Min1],
	])("%s lists its values", (_name, values, member) => {
		expect(values).toContain(member);
	});

	it("gives the length of a bar in ms", () => {
		expect(CandleInterval.toMs(CandleInterval.Min1)).toBe(60_000);
		expect(CandleInterval.toMs(CandleInterval.D1)).toBe(86_400_000);
	});
});
