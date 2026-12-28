import type { CandleData } from "@trading-model/contracts/market-data.types";
import { UnixTimestamp, Volume } from "@trading-model/primitives/primitives";
import { DAY_MS, MINUTE_MS } from "@trading-model/primitives/time";
import { FEATURE_LAYOUT } from "../feature-vector-codec";
import {
	buildFeatures,
	type CandleStep,
	createCandleNorms,
	updateCandleNorms,
} from "./feature-builder";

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
	{
		name: "trades",
		fields: ["Trades:BuyShare", "Trades:MeanSize", "Trades:MaxSize"],
	},
];

export const MARKET_GROUP_FIELDS = MARKET_GROUPS.flatMap(
	(group) => group.fields
);

/** The complete `minutes` bars of gap-free one-minute candles, aligned on the epoch. */
export function aggregate(
	candles: CandleData[],
	minutes: number
): CandleData[] {
	const barMs = minutes * MINUTE_MS;
	const bars: CandleData[] = [];
	// A daily series has no intraday bar.
	const [head] = candles;
	if (!head || head.closeTimestamp - head.timestamp + 1 !== MINUTE_MS) {
		return bars;
	}
	for (let end = minutes; end <= candles.length; end++) {
		const start = end - minutes;
		const first = candles[start];
		if (first.timestamp % barMs !== 0) {
			continue;
		}
		let high = first.high as number;
		let low = first.low as number;
		let volume = 0;
		for (let i = start; i < end; i++) {
			const bar = candles[i];
			high = Math.max(high, bar.high);
			low = Math.min(low, bar.low);
			volume += bar.volume;
		}
		bars.push({
			...first,
			high: high as CandleData["high"],
			low: low as CandleData["low"],
			close: candles[end - 1].close,
			volume: Volume.of(volume),
			closeTimestamp: UnixTimestamp.of(first.timestamp + barMs - 1),
		});
	}
	return bars;
}

/** What a group keeps of a stored record: a book itself is too large to hold for a training window. */
export interface RecordSummary {
	timestamp: number;
	/** Read as they are. */
	ratios: number[];
	/** Read over their mean of the 24 h up to the record. */
	quantities: [number, number];
}

/** The stored records the `order-book` and `trades` groups read, oldest first. */
export interface MarketRecords {
	books: readonly RecordSummary[];
	trades: readonly RecordSummary[];
}

/** Taker buy share of the volume, then the mean and largest trade size. */
export function summarizeTradeBar(bar: {
	timestamp: number;
	tradeCount: number;
	volume: number;
	buyVolume: number;
	maxTradeQuantity: number;
}): RecordSummary {
	return {
		timestamp: bar.timestamp,
		ratios: [bar.buyVolume / (bar.volume || 1)],
		quantities: [bar.volume / (bar.tradeCount || 1), bar.maxTradeQuantity],
	};
}

export function summarizeBook({
	timestamp,
	bids,
	asks,
}: {
	timestamp: number;
	bids: [number, number][];
	asks: [number, number][];
}): RecordSummary {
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

/** The inputs of each summary: ratios, then quantities over their mean of the 24 h up to it. */
function recordInputs(records: readonly RecordSummary[]): number[][] {
	const sums = [0, 0];
	let first = 0;
	return records.map((record, idx) => {
		sums[0] += record.quantities[0];
		sums[1] += record.quantities[1];
		for (; records[first].timestamp <= record.timestamp - DAY_MS; first++) {
			sums[0] -= records[first].quantities[0];
			sums[1] -= records[first].quantities[1];
		}
		const count = idx - first + 1;
		return [
			...record.ratios,
			...record.quantities.map(
				(value, side) => value / (sums[side] / count || 1)
			),
		];
	});
}

/** Writes at `offset` the latest record opened by a close, at most `maxAge` before it. */
function recordReader(
	records: readonly RecordSummary[],
	maxAge: number,
	offset: number
): (close: number, extra: Float32Array) => void {
	const inputs = recordInputs(records);
	let next = 0;
	return (close, extra) => {
		while (next < records.length && records[next].timestamp <= close) {
			next++;
		}
		if (next > 0 && close - records[next - 1].timestamp <= maxAge) {
			extra.set(inputs[next - 1], offset);
		}
	};
}

/**
 * Appends every market group to each step's extra inputs (after the signals),
 * from what was known at the close of its bar (ADR-0030): the last closed
 * higher-cadence candle, the latest book taken before the close and at most
 * 5 min old, and the trades of the bar's own minute, normalised on a fixed history (MARKET_LOOKBACK_BARS), so that the
 * trainer and a decision read the same values. A group without that history
 * reads zeros. `candles`: the gap-free one-minute series the steps were built
 * from (step `i` is candle `i + 1`).
 */
export function addMarketGroups(
	steps: readonly Pick<CandleStep, "features">[],
	candles: CandleData[],
	{ books, trades }: MarketRecords = { books: [], trades: [] }
): void {
	const higher = CANDLE_MINUTES.map((minutes) => ({
		bars: aggregate(candles, minutes),
		barMs: minutes * MINUTE_MS,
		next: 0,
		inputs: undefined as Float32Array | undefined,
	}));
	const bookStart = higher.length * CANDLE_WIDTH;
	const readers = [
		recordReader(books, BOOK_MAX_AGE_MS, bookStart),
		// A trade bar is stamped with its minute's open: only the step's own minute.
		recordReader(trades, MINUTE_MS - 1, bookStart + BOOK_FIELDS.length),
	];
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
		for (const read of readers) {
			read(close, extra);
		}
		step.features.signals = new Float32Array([
			...step.features.signals,
			...extra,
		]);
	});
}
