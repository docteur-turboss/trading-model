import type { Signal } from "@trading-model/contracts/wire/signals";
import { TradingSymbol } from "@trading-model/primitives/primitives";
import { DAY_MS } from "@trading-model/primitives/time";
import { SignalBarHistory } from "../../../src/signals/signal-bar-history";
import { daySignals } from "../fixtures";

const AT = Date.parse("2026-03-20T00:00:00Z");

function day(date: string, close: number, skip: string[] = []): Signal[] {
	const metrics = {
		open: close,
		high: close + 1,
		low: close - 1,
		close,
		volume: 10,
	};
	return daySignals(date, metrics).filter(
		(s) => !skip.includes(s.payload.metric)
	) as unknown as Signal[];
}

const issues: string[] = [];

function history(signals: Signal[]): SignalBarHistory {
	return new SignalBarHistory(
		{
			loadWindow: async (_asset, _from, to) =>
				signals.filter((s) => Date.parse(s.observedAt) <= to),
		},
		new Map([[TradingSymbol.of("AAPL"), "equity"]]),
		(symbol, issue) => issues.push(`${symbol}:${issue}`)
	);
}

describe("SignalBarHistory", () => {
	const aapl = TradingSymbol.of("AAPL");

	it("rebuilds one daily bar per complete day and drops an incomplete one", async () => {
		const bars = await history([
			...day("2026-03-16", 100),
			...day("2026-03-17", 101, ["volume"]),
			...day("2026-03-18", 102),
		]).loadWindow(aapl, AT, 10);
		expect(bars.map((bar) => bar.close)).toEqual([100, 102]);
		expect(bars[0].closeTimestamp).toBe(Date.parse("2026-03-17T00:00:00Z") - 1);
	});

	it("scales a day's prices to its adjusted close", async () => {
		const [bar] = await history([
			...day("2026-03-16", 100),
			...(daySignals("2026-03-16", {
				adjusted_close: 50,
			}) as unknown as Signal[]),
		]).loadWindow(aapl, AT, 10);
		expect([bar.open, bar.close, bar.volume]).toEqual([50, 50, 10]);
	});

	it("counts a split-like jump and an incomplete day once per day, however often they are read", async () => {
		issues.length = 0;
		const source = history([
			...day("2026-03-16", 400),
			...day("2026-03-17", 100),
			...day("2026-03-18", 101, ["volume"]),
		]);
		for (let cycle = 0; cycle < 3; cycle++) {
			const bars = await source.loadWindow(aapl, AT, 10);
			expect(bars.map((bar) => bar.close)).toEqual([400, 100]);
		}
		expect(issues).toEqual(["AAPL:split_suspect", "AAPL:incomplete_day"]);
	});

	it("forgets the issues of days that left the window", async () => {
		issues.length = 0;
		const old = day("2026-03-16", 100, ["volume"]);
		const signals = [...old, ...day("2026-03-18", 101)];
		const source = history(signals);
		await source.loadWindow(aapl, AT, 10);
		// The window moves past the incomplete day: its mark is dropped.
		signals.splice(0, old.length);
		await source.loadWindow(aapl, AT, 10);
		signals.unshift(...old);
		await source.loadWindow(aapl, AT, 10);
		expect(issues).toEqual(["AAPL:incomplete_day", "AAPL:incomplete_day"]);
	});

	it.each([
		["reads 1.5 calendar days per bar", 10, AT - 15 * DAY_MS],
		["never reads before 1970, whatever the size", 145_000, 0],
	])("%s", async (_name, size, expected) => {
		const loadWindow = jest.fn(
			async (
				_asset: string,
				_from: number,
				_to: number
			): Promise<Signal[]> => []
		);
		await new SignalBarHistory({ loadWindow }, new Map()).loadWindow(
			aapl,
			AT,
			size
		);
		expect(loadWindow).toHaveBeenCalledWith(aapl, expected, AT);
	});
});
