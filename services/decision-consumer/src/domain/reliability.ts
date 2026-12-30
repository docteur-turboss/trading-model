import type { AllocationDecided } from "@trading-model/contracts/decision-events";
import type { CandleData } from "@trading-model/contracts/market-data.types";

/** Judged advices below which an analyst has no reliability (owner decision, 2026-12-29). */
const MIN_JUDGED = 20;
const WINDOW = 100;

type Advised = Pick<AllocationDecided["analysts"][number], "output" | "view">;

/**
 * Right or wrong, as in training: a distribution advice is right when the real return over its
 * horizon falls in the class announced, class `k` holding `[bounds[k-1], bounds[k])` (`classOf` of
 * trader-trainer). A vector advice is right when its score has the sign of the return: a neutral
 * score (0) is right only when the price did not move.
 */
export const isRight = (
	{ output, view }: Advised,
	bounds: readonly number[],
	change: number
): boolean =>
	output === "vector"
		? Math.sign(view) === Math.sign(change)
		: bounds.filter((bound) => change >= bound).length === view;

interface Advice extends Advised {
	end: number;
	price: number;
	bounds: readonly number[];
}

/** What `update` reads on a bar: its candles and the class bounds of each analyst, by market symbol. */
export interface Market {
	intervalMs: number;
	candles: ReadonlyMap<string, CandleData[]>;
	bounds: ReadonlyMap<string, readonly number[]>;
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
					seen.rights.push(isRight(one, one.bounds, now / one.price - 1));
				}
			}
			seen.pending = seen.pending.filter((one) => one.end > last);
			seen.rights = seen.rights.slice(-WINDOW);
			const price = close(analyst.bar);
			if (analyst.horizon && Number.isFinite(price)) {
				seen.pending.push({
					...analyst,
					end: analyst.bar + analyst.horizon * market.intervalMs,
					price,
					bounds: market.bounds.get(analyst.symbol) ?? [],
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
