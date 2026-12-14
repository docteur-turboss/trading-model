import type { CandleData } from "@trading-model/contracts/market-data.types";
import { UnixTimestamp, Volume } from "@trading-model/primitives/primitives";
import { FEATURE_LAYOUT } from "../feature-vector-codec";
import {
	buildFeatures,
	type CandleStep,
	createCandleNorms,
	DAY_MS,
	updateCandleNorms,
} from "./feature-builder";

const MINUTE_MS = 60_000;
const CANDLE_MINUTES = [5, 15, 60] as const;
/** The candle fields and sliding closes of a bar: the layout without its bias. */
const CANDLE_WIDTH = FEATURE_LAYOUT.dim - 1;
const BOOK_MAX_AGE_MS = 5 * MINUTE_MS;
/** Closed higher-cadence bars a group is normalised on: a fixed history, not the window's. */
const HIGHER_BARS = 24;
/**
 * One-minute bars before a decision that the market groups read: 24 complete
 * 1 h bars plus the one in progress (the 24 h of books fit in them). Any window
 * at least this long gives a bar the same group inputs.
 */
export const MARKET_LOOKBACK_BARS = (HIGHER_BARS + 1) * 60;
const BOOK_FIELDS = [
	"SpreadRatio",
	"Imbalance10",
	"Imbalance100",
	"BidQuantity10",
	"AskQuantity10",
];

/** Input groups added by FEATURE_MARKET_INPUT_GROUPS (ADR-0099), in input order: each one a mask group. */
export const MARKET_GROUPS = [
	...CANDLE_MINUTES.map((minutes) => {
		const cadence = minutes === 60 ? "1h" : `${minutes}m`;
		return {
			name: `candles-${cadence}`,
			fields: FEATURE_LAYOUT.fields
				.slice(0, CANDLE_WIDTH)
				.map((field) => `Candles${cadence}:${field}`),
		};
	}),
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

/** What the group keeps of a stored book: the book itself is too large to hold for a training window. */
export interface BookSummary {
	timestamp: number;
	/** Spread over mid, then the top-10 and top-100 imbalances. */
	ratios: number[];
	/** Bid and ask quantity of the top 10 levels. */
	quantities: [number, number];
}

export function summarizeBook({
	timestamp,
	bids,
	asks,
}: {
	timestamp: number;
	bids: [number, number][];
	asks: [number, number][];
}): BookSummary {
	const quantity = (side: [number, number][], levels: number) =>
		side.slice(0, levels).reduce((sum, level) => sum + level[1], 0);
	const imbalance = (levels: number) => {
		const bid = quantity(bids, levels);
		const ask = quantity(asks, levels);
		return (bid - ask) / (bid + ask || 1);
	};
	const bid = bids[0]?.[0];
	const ask = asks[0]?.[0];
	return {
		timestamp,
		ratios: [
			bid && ask ? (ask - bid) / ((ask + bid) / 2) : 0,
			imbalance(10),
			imbalance(100),
		],
		quantities: [quantity(bids, 10), quantity(asks, 10)],
	};
}

/** Candle and sliding inputs of bar `end - 1`, normalised on the HIGHER_BARS bars up to it. */
function higherInputs(bars: CandleData[], end: number): Float32Array {
	const candles = bars.slice(end - HIGHER_BARS, end);
	const norm = { candle: createCandleNorms() };
	for (const candle of candles) {
		updateCandleNorms(norm.candle, candle);
	}
	return buildFeatures({ state: { candles, norm }, idx: HIGHER_BARS - 1 })
		.toFloat32Array()
		.subarray(0, CANDLE_WIDTH);
}

/** The book inputs of each summary: ratios, then quantities over their mean of the 24 h up to it. */
function bookInputs(books: readonly BookSummary[]): number[][] {
	const sums = [0, 0];
	let first = 0;
	return books.map((book, idx) => {
		sums[0] += book.quantities[0];
		sums[1] += book.quantities[1];
		for (; books[first].timestamp <= book.timestamp - DAY_MS; first++) {
			sums[0] -= books[first].quantities[0];
			sums[1] -= books[first].quantities[1];
		}
		const count = idx - first + 1;
		return [
			...book.ratios,
			...book.quantities.map(
				(value, side) => value / (sums[side] / count || 1)
			),
		];
	});
}

/**
 * Appends every market group to each step's extra inputs (after the signals),
 * from what was known at the close of its bar (ADR-0030): the last closed
 * higher-cadence candle and the latest book taken before the close and at most
 * 5 min old, normalised on a fixed history (MARKET_LOOKBACK_BARS), so that the
 * trainer and a decision read the same values. A group without that history
 * reads zeros. `candles`: the gap-free one-minute series the steps were built
 * from (step `i` is candle `i + 1`); `books`: oldest first.
 */
export function addMarketGroups(
	steps: readonly Pick<CandleStep, "features">[],
	candles: CandleData[],
	books: readonly BookSummary[] = []
): void {
	const higher = CANDLE_MINUTES.map((minutes) => ({
		bars: aggregate(candles, minutes),
		barMs: minutes * MINUTE_MS,
		next: 0,
		inputs: undefined as Float32Array | undefined,
	}));
	const perBook = bookInputs(books);
	let book = 0;
	steps.forEach((step, idx) => {
		const close = candles[idx + 1].closeTimestamp;
		const extra = new Float32Array(MARKET_GROUP_FIELDS.length);
		higher.forEach((series, group) => {
			const before = series.next;
			while (
				series.next < series.bars.length &&
				series.bars[series.next].closeTimestamp <= close
			) {
				series.next++;
			}
			if (series.next !== before && series.next >= HIGHER_BARS) {
				series.inputs = higherInputs(series.bars, series.next);
			}
			if (series.inputs) {
				extra.set(series.inputs, group * CANDLE_WIDTH);
			}
		});
		while (book < books.length && books[book].timestamp <= close) {
			book++;
		}
		if (book > 0 && close - books[book - 1].timestamp <= BOOK_MAX_AGE_MS) {
			extra.set(perBook[book - 1], higher.length * CANDLE_WIDTH);
		}
		step.features.signals = new Float32Array([
			...step.features.signals,
			...extra,
		]);
	});
}
