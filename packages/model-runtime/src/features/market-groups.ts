import type { CandleData } from "@trading-model/contracts/market-data.types";
import { UnixTimestamp, Volume } from "@trading-model/primitives/primitives";
import { FEATURE_LAYOUT } from "../feature-vector-codec";
import type { OrderBookSnapshot } from "../model-api/scraper-client";
import { type CandleStep, candleSteps } from "./feature-builder";
import { NormalizationStats } from "./normalization-stats";

const MINUTE_MS = 60_000;
const CANDLE_MINUTES = [5, 15, 60] as const;
/** The candle fields and sliding closes of a bar: the layout without its bias. */
const CANDLE_WIDTH = FEATURE_LAYOUT.dim - 1;
const BOOK_MAX_AGE_MS = 5 * MINUTE_MS;
const BOOK_FIELDS = [
	"SpreadRatio",
	"Imbalance10",
	"Imbalance100",
	"BidQuantity10",
	"AskQuantity10",
];

/** Input groups added by FEATURE_MARKET_INPUT_GROUPS (ADR-0099), in input order: each one a mask group. */
export const MARKET_GROUPS = [
	...CANDLE_MINUTES.map((minutes) => ({
		name: `candles-${minutes}m`,
		fields: FEATURE_LAYOUT.fields
			.slice(0, CANDLE_WIDTH)
			.map((field) => `Candles${minutes}m:${field}`),
	})),
	{
		name: "order-book",
		fields: BOOK_FIELDS.map((field) => `OrderBook:${field}`),
	},
];

export const MARKET_GROUP_FIELDS = MARKET_GROUPS.flatMap(
	(group) => group.fields
);

/** The complete `minutes` bars of gap-free one-minute candles, aligned on the epoch. */
function aggregate(candles: CandleData[], minutes: number): CandleData[] {
	const barMs = minutes * MINUTE_MS;
	const bars: CandleData[] = [];
	// A daily series has no intraday bar.
	const [head] = candles;
	if (!head || head.closeTimestamp - head.timestamp + 1 !== MINUTE_MS) {
		return bars;
	}
	for (let end = minutes; end <= candles.length; end++) {
		const part = candles.slice(end - minutes, end);
		const [first] = part;
		if (first.timestamp % barMs !== 0) {
			continue;
		}
		bars.push({
			...first,
			high: Math.max(...part.map((bar) => bar.high)) as CandleData["high"],
			low: Math.min(...part.map((bar) => bar.low)) as CandleData["low"],
			close: part[minutes - 1].close,
			volume: Volume.of(part.reduce((sum, bar) => sum + bar.volume, 0)),
			closeTimestamp: UnixTimestamp.of(first.timestamp + barMs - 1),
		});
	}
	return bars;
}

/** Spread over mid, imbalances, then the top-10 quantities over their mean so far (`norms`). */
function bookFeatures(
	{ bids, asks }: OrderBookSnapshot,
	norms: NormalizationStats[]
): number[] {
	const quantity = (side: [number, number][], levels: number) =>
		side.slice(0, levels).reduce((sum, level) => sum + level[1], 0);
	const imbalance = (levels: number) => {
		const bid = quantity(bids, levels);
		const ask = quantity(asks, levels);
		return (bid - ask) / (bid + ask || 1);
	};
	const bid = bids[0]?.[0];
	const ask = asks[0]?.[0];
	return [
		bid && ask ? (ask - bid) / ((ask + bid) / 2) : 0,
		imbalance(10),
		imbalance(100),
		...[quantity(bids, 10), quantity(asks, 10)].map((value, side) => {
			norms[side].update(value);
			return value / (norms[side].getMean() || 1);
		}),
	];
}

/**
 * Appends every market group to each step's extra inputs (after the signals),
 * from what was known at the close of its bar (ADR-0030): the last closed
 * higher-cadence candle, the latest book taken before the close and at most
 * 5 min old. A group with no data reads zeros. `candles`: the gap-free
 * one-minute series the steps were built from (step `i` is candle `i + 1`);
 * `books`: oldest first.
 */
export function addMarketGroups(
	steps: readonly Pick<CandleStep, "features">[],
	candles: CandleData[],
	books: readonly OrderBookSnapshot[] = []
): void {
	const higher = CANDLE_MINUTES.map((minutes) => ({
		steps: candleSteps(aggregate(candles, minutes)),
		barMs: minutes * MINUTE_MS,
		next: 0,
	}));
	const norms = [new NormalizationStats(), new NormalizationStats()];
	let book = 0;
	let bookInputs: number[] = [];
	steps.forEach((step, idx) => {
		const close = candles[idx + 1].closeTimestamp;
		const extra = new Float32Array(MARKET_GROUP_FIELDS.length);
		higher.forEach((series, group) => {
			while (
				series.next < series.steps.length &&
				series.steps[series.next].timestamp + series.barMs - 1 <= close
			) {
				series.next++;
			}
			const last = series.steps[series.next - 1];
			if (last) {
				extra.set(
					last.features.toFloat32Array().subarray(0, CANDLE_WIDTH),
					group * CANDLE_WIDTH
				);
			}
		});
		while (book < books.length && books[book].timestamp <= close) {
			bookInputs = bookFeatures(books[book++], norms);
		}
		if (book > 0 && close - books[book - 1].timestamp <= BOOK_MAX_AGE_MS) {
			extra.set(bookInputs, higher.length * CANDLE_WIDTH);
		}
		step.features.signals = new Float32Array([
			...step.features.signals,
			...extra,
		]);
	});
}
