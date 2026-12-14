/**
 * Binance REST stub for the E2E data-flow test: serves the public market data
 * endpoints the financial-scraper calls, in the exact wire format of
 * api.binance.com (depth levels and klines are tuples, numbers are strings).
 * Keep the shapes in sync with the real API: a stub that invents its own
 * format hides the parsing bugs this test exists to catch.
 *
 * Usage: bun server.mjs (listens on PORT, default 8080)
 */
import http from "node:http";

const PORT = Number(process.env.PORT ?? 8080);
const MINUTE = 60_000;
const BASE_PRICE = { BTCUSDT: 80_000, ETHUSDT: 3_000 };

// Klines, ticker and depth rise 0.3%/min (200 bars back from the stub start, so prices stay positive; same
// value on every fetch of a bar). Ticker and depth follow the last bar: risk-execution rejects an intent
// priced more than 1% away from its market (price_gap).
const START_MINUTE = Math.floor(Date.now() / MINUTE);
const trend = (symbol, openTime) => (BASE_PRICE[symbol] ?? 100) * 0.003 * (openTime / MINUTE - START_MINUTE + 200);

const price = (symbol, delta = 0) => ((BASE_PRICE[symbol] ?? 100) + delta).toFixed(8);
// Price of the current bar, for the endpoints that quote "now".
const quote = (symbol, delta = 0) => price(symbol, trend(symbol, Math.floor(Date.now() / MINUTE) * MINUTE) + delta);

function symbolsParam(url) {
	const raw = url.searchParams.get("symbols");
	return raw ? JSON.parse(raw) : [url.searchParams.get("symbol")];
}

function depth(symbol, limit) {
	const levels = (side) => Array.from({ length: Math.min(limit, 5) }, (_, i) => [quote(symbol, side * (i + 1)), "0.50000000"]);
	return { lastUpdateId: Date.now(), bids: levels(-1), asks: levels(1) };
}

// Like Binance: ascending, the still-open candle last; from `startTime` when
// given, else the latest 200 candles whatever `limit` says: the trainer needs
// ~120 for its split plus embargo (issue #1648) within the E2E delay.
function klines(symbol, limit, startTime) {
	const lastOpen = Math.floor(Date.now() / MINUTE) * MINUTE;
	const count = startTime ? Math.min(limit, 200) : 200;
	const firstOpen = startTime ? Math.ceil(startTime / MINUTE) * MINUTE : lastOpen - (count - 1) * MINUTE;
	const length = Math.max(0, Math.min(count, (lastOpen - firstOpen) / MINUTE + 1));
	return Array.from({ length }, (_, i) => {
		const openTime = firstOpen + i * MINUTE;
		return [
			openTime,
			price(symbol, trend(symbol, openTime)),
			price(symbol, trend(symbol, openTime) + 10),
			price(symbol, trend(symbol, openTime) - 10),
			price(symbol, trend(symbol, openTime) + 5),
			"1.00000000",
			openTime + MINUTE - 1,
			price(symbol, trend(symbol, openTime)),
			42,
			"0.50000000",
			price(symbol, trend(symbol, openTime)),
			"0",
		];
	});
}

// Like Binance: ascending, `startTime`/`endTime` inclusive. Two trades a minute,
// a taker buy at :10 and a taker sell at :40; the id is derived from the time
// (2 per minute since the epoch), so `fromId` resumes where a page stopped.
function aggTrades(symbol, startTime, endTime, fromId, limit) {
	const now = Date.now();
	const trades = [];
	for (let a = fromId ?? Math.floor((startTime ?? now - MINUTE) / MINUTE) * 2; trades.length < limit; a++) {
		const T = Math.floor(a / 2) * MINUTE + (a % 2 ? 40_000 : 10_000);
		if (T > Math.min(endTime ?? now, now)) break;
		if (startTime === undefined || T >= startTime) {
			trades.push({ a, p: quote(symbol), q: a % 2 ? "0.20000000" : "0.30000000", f: a, l: a, T, m: a % 2 === 1, M: true });
		}
	}
	return trades;
}

function ticker24h(symbol) {
	const now = Date.now();
	return {
		symbol,
		priceChange: "5.00000000",
		priceChangePercent: "0.010",
		weightedAvgPrice: quote(symbol),
		prevClosePrice: quote(symbol),
		lastPrice: quote(symbol, 5),
		lastQty: "0.01000000",
		bidPrice: quote(symbol, -1),
		bidQty: "0.50000000",
		askPrice: quote(symbol, 1),
		askQty: "0.50000000",
		openPrice: quote(symbol),
		highPrice: quote(symbol, 10),
		lowPrice: quote(symbol, -10),
		volume: "100.00000000",
		quoteVolume: "8000000.00000000",
		openTime: now - 24 * 60 * MINUTE,
		closeTime: now,
		firstId: 1,
		lastId: 100,
		count: 100,
	};
}

const ROUTES = {
	"/api/v3/ping": () => ({}),
	"/api/v3/depth": (url) => depth(url.searchParams.get("symbol"), Number(url.searchParams.get("limit") ?? 100)),
	"/api/v3/klines": (url) => klines(url.searchParams.get("symbol"), Number(url.searchParams.get("limit") ?? 500), Number(url.searchParams.get("startTime") ?? 0)),
	"/api/v3/ticker/24hr": (url) => symbolsParam(url).map(ticker24h),
	"/api/v3/aggTrades": (url) => {
		const num = (name) => (url.searchParams.has(name) ? Number(url.searchParams.get(name)) : undefined);
		return aggTrades(url.searchParams.get("symbol"), num("startTime"), num("endTime"), num("fromId"), num("limit") ?? 500);
	},
};

http
	.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://stub");
		const route = ROUTES[url.pathname];
		console.log(`${req.method} ${url.pathname}${url.search} -> ${route ? 200 : 404}`);
		res.writeHead(route ? 200 : 404, { "Content-Type": "application/json" });
		res.end(JSON.stringify(route ? route(url) : { code: -1, msg: "Not stubbed" }));
	})
	.listen(PORT, () => console.log(`Binance stub listening on ${PORT}`));
