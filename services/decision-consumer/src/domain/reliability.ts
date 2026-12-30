import type { AllocationDecided } from "@trading-model/contracts/decision-events";
import type { CandleData } from "@trading-model/contracts/market-data.types";

/** Judged advices below which an analyst has no reliability (owner decision, 2026-12-29). */
const MIN_JUDGED = 20;
/** Latest judged advices that count. */
const WINDOW = 100;

/**
 * Direction an advice takes: -1, 0 (neutral) or 1. A vector analyst's score gives its sign;
 * a distribution analyst's class index (lowest return first) is read around the middle of its
 * `classes`, so the middle class of an odd count is neutral.
 */
export const direction = (
	{
		output,
		view,
	}: Pick<AllocationDecided["analysts"][number], "output" | "view">,
	classes: number
): number => Math.sign(output === "vector" ? view : view - (classes - 1) / 2);

/**
 * Right or wrong: the advice is right when its direction is the sign of the real return over
 * its horizon. A neutral advice is right only when the price did not move: no threshold exists.
 */
export const isRight = (advised: number, change: number): boolean =>
	Math.sign(advised) === Math.sign(change);

interface Advice {
	end: number;
	direction: number;
	price: number;
}

/** What `update` reads on a bar: its candles and the classes of each analyst, by market symbol. */
export interface Market {
	intervalMs: number;
	candles: ReadonlyMap<string, CandleData[]>;
	classes: ReadonlyMap<string, number>;
}

/**
 * Past reliability of each analyst, from the advices published and the price that followed.
 * In memory: a restart loses the advices not yet judged. A new model version starts again.
 */
export class Reliability {
	private readonly _seen = new Map<
		string,
		{ version: string; pending: Advice[]; rights: boolean[] }
	>();

	/** Judges the advices whose horizon is over on these candles, then keeps this bar's advices. */
	update(
		version: string,
		analysts: AllocationDecided["analysts"],
		market: Market
	): void {
		for (const analyst of analysts) {
			const rows = market.candles.get(analyst.symbol) ?? [];
			const close = (at: number) =>
				Number(rows.find((row) => row.timestamp === at)?.close);
			let seen = this._seen.get(analyst.symbol);
			if (seen?.version !== version) {
				seen = { version, pending: [], rights: [] };
				this._seen.set(analyst.symbol, seen);
			}
			const last = rows[rows.length - 1]?.timestamp ?? 0;
			for (const one of seen.pending.filter((one) => one.end <= last)) {
				// A missing candle (gap): the advice cannot be judged, it is dropped.
				const now = close(one.end);
				if (Number.isFinite(now)) {
					seen.rights.push(isRight(one.direction, now / one.price - 1));
				}
			}
			seen.pending = seen.pending.filter((one) => one.end > last);
			seen.rights = seen.rights.slice(-WINDOW);
			const price = close(analyst.bar);
			if (analyst.horizon && Number.isFinite(price)) {
				seen.pending.push({
					end: analyst.bar + analyst.horizon * market.intervalMs,
					direction: direction(
						analyst,
						market.classes.get(analyst.symbol) ?? 0
					),
					price,
				});
			}
		}
	}

	/** Advices counted and the share of them right; no share under {@link MIN_JUDGED}. */
	read(symbol: string): { judged: number; reliability?: number } {
		const { rights = [] } = this._seen.get(symbol) ?? {};
		return {
			judged: rights.length,
			...(rights.length >= MIN_JUDGED && {
				reliability: rights.filter(Boolean).length / rights.length,
			}),
		};
	}
}
