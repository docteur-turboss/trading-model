/**
 * Downloads historical candles from the public Binance REST API (no key) into
 * a JSON file for scripts/mt4-walk-forward.ts.
 *
 *   bun scripts/fetch-klines.ts <SYMBOL> <interval> <count> <out.json> [trades]
 *   bun scripts/fetch-klines.ts BTCUSDT 1h 4000 /tmp/btc-1h.json
 *
 * Writes `{ symbol, interval, klines: [openTime, open, high, low, close,
 * volume, closeTime, quoteVolume, tradeCount, takerBuyVolume][] }`, oldest
 * first, ending at the last closed candle. The last three are the trade
 * fields (quote volume, trade count, taker buy volume). `trades` adds `trades`:
 * the per-minute aggregates of the same span, as financial-scraper stores them.
 */
import { writeFileSync } from "node:fs";

const BINANCE_KLINES = "https://api.binance.com/api/v3/klines";
const PAGE = 1000;

/** The first 10 Binance kline fields, as numbers. */
type Kline = number[];
const FIELDS = 10;

async function fetchPage(
	symbol: string,
	interval: string,
	endTime: number
): Promise<Kline[]> {
	const url = `${BINANCE_KLINES}?symbol=${symbol}&interval=${interval}&limit=${PAGE}&endTime=${endTime}`;
	const response = await fetch(url);
	if (!response.ok) {
		throw new Error(`${url}: HTTP ${response.status}`);
	}
	const rows = (await response.json()) as (string | number)[][];
	return rows.map((row) => row.slice(0, FIELDS).map((value) => Number(value)));
}

async function fetchTradeBars(symbol: string, from: number, to: number) {
	const bars = new Map<
		number,
		Record<"tradeCount" | "volume" | "buyVolume" | "maxTradeQuantity", number>
	>();
	let query = `startTime=${from}`;
	while (true) {
		const url = `https://api.binance.com/api/v3/aggTrades?symbol=${symbol}&limit=${PAGE}&${query}`;
		const response = await fetch(url);
		if (!response.ok) {
			throw new Error(`${url}: HTTP ${response.status}`);
		}
		// a: id, q: quantity, T: time, m: the buyer is the maker (a taker sell).
		const page = (await response.json()) as Record<
			"a" | "q" | "T" | "m",
			unknown
		>[];
		for (const trade of page) {
			const timestamp = Number(trade.T) - (Number(trade.T) % 60_000);
			const quantity = Number(trade.q);
			const bar = bars.get(timestamp) ?? {
				tradeCount: 0,
				volume: 0,
				buyVolume: 0,
				maxTradeQuantity: 0,
			};
			bar.tradeCount++;
			bar.volume += quantity;
			bar.buyVolume += trade.m ? 0 : quantity;
			bar.maxTradeQuantity = Math.max(bar.maxTradeQuantity, quantity);
			bars.set(timestamp, bar);
		}
		const last = page[page.length - 1];
		if (page.length < PAGE || Number(last.T) > to) {
			break;
		}
		query = `fromId=${Number(last.a) + 1}`;
	}
	return [...bars]
		.filter(([timestamp]) => timestamp <= to)
		.map(([timestamp, bar]) => ({ timestamp, ...bar }));
}

async function main(): Promise<void> {
	const [symbol, interval, countArg, out, withTrades] = process.argv.slice(2);
	if (!(symbol && interval && countArg && out)) {
		throw new Error(
			"usage: bun scripts/fetch-klines.ts <SYMBOL> <interval> <count> <out.json>"
		);
	}
	const count = Number(countArg);
	const klines: Kline[] = [];
	// The candle still open is excluded: its close is not final.
	let endTime = Date.now();
	while (klines.length < count) {
		const page = (await fetchPage(symbol, interval, endTime)).filter(
			(kline) => kline[6] < Date.now()
		);
		if (page.length === 0) {
			break;
		}
		klines.unshift(...page);
		endTime = page[0][0] - 1;
	}
	const kept = klines.slice(-count);
	const trades =
		withTrades === "trades"
			? await fetchTradeBars(symbol, kept[0][0], kept[kept.length - 1][6])
			: undefined;
	writeFileSync(
		out,
		JSON.stringify({ symbol, interval, klines: kept, trades })
	);
	console.log(
		`${symbol} ${interval}: ${kept.length} candles, ${new Date(kept[0][0]).toISOString()} → ${new Date(kept[kept.length - 1][6]).toISOString()}`
	);
}

main().catch((err: unknown) => {
	console.error(err);
	process.exit(1);
});
