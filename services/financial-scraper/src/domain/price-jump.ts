import type { CandleData } from "./market-data.types";

/**
 * Largest |ln(close / reference close)| accepted for one candle: ln 2 = a
 * x2 / x0.5 move, far above any real one-candle move on listed pairs
 * (a -40 % crash is 0.51) and far below a x10 tick (2.3).
 */
const MAX_LOG_PRICE_JUMP = Math.LN2;

/** Consecutive agreeing closes that make a jump a new price level, not a bad tick. */
const LEVEL_CHANGE_CONFIRMATIONS = 3;

const isJump = (close: number, reference: number): boolean =>
	Math.abs(Math.log(close / reference)) > MAX_LOG_PRICE_JUMP;

/**
 * Splits a series (oldest first) into the candles to keep and those whose
 * close jumps beyond `MAX_LOG_PRICE_JUMP` from the last kept close, starting at
 * `referenceClose` (last stored close). Without it, the series median (the
 * upper one for an even count) is used: a single candle is kept, and of two the
 * higher close wins. `LEVEL_CHANGE_CONFIRMATIONS` consecutive jumping candles
 * close to each other are kept: a real level change must not block the series.
 */
export function dropPriceJumps(
	candles: CandleData[],
	referenceClose?: number
): {
	kept: CandleData[];
	dropped: CandleData[];
} {
	const sorted = candles
		.map((candle) => candle.close)
		.sort((low, high) => low - high);
	let reference = referenceClose ?? sorted[Math.floor(sorted.length / 2)];
	const kept: CandleData[] = [];
	const dropped: CandleData[] = [];
	/** Jumping candles in a row, each close to the previous one. */
	let run: CandleData[] = [];
	for (const candle of candles) {
		const jumps = isJump(candle.close, reference);
		const previous = run[run.length - 1];
		if (!jumps || (previous && isJump(candle.close, previous.close))) {
			dropped.push(...run);
			run = [];
		}
		if (jumps) {
			run.push(candle);
			if (run.length < LEVEL_CHANGE_CONFIRMATIONS) {
				continue;
			}
			kept.push(...run);
			run = [];
		} else {
			kept.push(candle);
		}
		reference = candle.close;
	}
	return { kept, dropped: [...dropped, ...run] };
}
