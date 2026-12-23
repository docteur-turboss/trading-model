import { getLogger } from "@trading-model/contracts/logger-registry";
import type { CandleInterval } from "@trading-model/contracts/market-data.types";
import {
	type TradingSymbol,
	UnixTimestamp,
} from "@trading-model/primitives/primitives";
import {
	CANDLES_PERSISTED_TOTAL,
	SYMBOLS_FAILED_TOTAL,
} from "../config/metrics";
import type {
	CandleSeries,
	LastCandle,
	MarketDataSnapshot,
} from "../domain/market-data-snapshot";
import type { MarketDataSourcePort } from "../domain/ports/market-data-source.port";

/** One scrape of a symbol: fetch from the source, then persist (wired by config/container.ts). */
export interface WorkerOrchestratorDeps {
	source: MarketDataSourcePort;
	persist(snapshot: MarketDataSnapshot): Promise<void>;
	/** Newest persisted candle of the series (undefined: none). */
	lastCandle(series: CandleSeries): Promise<LastCandle | undefined>;
}

interface SymbolState {
	/** Open time of the next candle to fetch. */
	cursor?: UnixTimestamp;
	lastClose?: number;
	/** Fetch cursor read from the newest persisted candle (once per process). */
	cursorLoaded: boolean;
	/** Cycles in a row that held the cursor before a dropped candle. */
	holds: number;
}

const MAX_HOLDS = 3;

/**
 * Runs the scrape of every tracked symbol. Each symbol is isolated: its
 * failure is logged and counted, the others go on.
 *
 * The fetch resumes at the newest persisted candle, so a restart loses none.
 */
export class WorkerOrchestrator {
	private readonly _states = new Map<TradingSymbol, SymbolState>();

	constructor(
		private readonly _symbols: TradingSymbol[],
		private readonly _candleInterval: CandleInterval,
		private readonly _deps: WorkerOrchestratorDeps
	) {
		// Series at 0 from the start: increase() then sees the first failure,
		// and a symbol that never persists a candle (SymbolMarketDataStale).
		for (const symbol of _symbols) {
			CANDLES_PERSISTED_TOTAL.inc({ symbol }, 0);
			SYMBOLS_FAILED_TOTAL.inc({ symbol }, 0);
		}
	}

	/**
	 * Once `signal` fires (stop), no symbol starts another step: at most
	 * the requests already in flight finish.
	 */
	async executeAll(signal?: AbortSignal): Promise<void> {
		this._deps.source.beginCycle?.(this._symbols, signal);
		const settled = await Promise.allSettled(
			this._symbols.map((symbol) => this._scrape(symbol, signal))
		);

		if (signal?.aborted) {
			return; // Aborted symbols are not failures.
		}

		settled.forEach((outcome, index) => {
			const symbol = this._symbols[index];
			if (outcome.status === "rejected") {
				getLogger().error("Symbol scrape failed", {
					context: { source: this._deps.source.id, symbol },
					error: outcome.reason,
				});
				SYMBOLS_FAILED_TOTAL.inc({ symbol });
			}
		});
	}

	private async _scrape(
		symbol: TradingSymbol,
		signal?: AbortSignal
	): Promise<void> {
		const state = this._stateOf(symbol);
		signal?.throwIfAborted();
		await this._loadCursor(symbol, state);
		signal?.throwIfAborted();
		const snapshot = await this._deps.source.fetchSnapshot({
			symbol,
			interval: this._candleInterval,
			candleStartTime: state.cursor,
			referenceClose: state.lastClose,
			signal,
		});

		signal?.throwIfAborted();
		await this._deps.persist(snapshot);
		this._deps.source.confirm?.(symbol);
		getLogger().debug("Data persisted");
		// Moves past the last persisted candle; a failed cycle is fetched again.
		// A candle dropped for a price jump is read again, MAX_HOLDS times at most:
		// a level change is confirmed by the candles after it, not by waiting.
		const { heldFrom } = snapshot;
		const held = heldFrom !== undefined && state.holds < MAX_HOLDS;
		state.holds = held ? state.holds + 1 : 0;
		const last = snapshot.candles?.at(-1);
		if (held) {
			state.cursor = heldFrom;
			state.lastClose =
				snapshot.candles?.filter((candle) => candle.timestamp < heldFrom).at(-1)
					?.close ?? state.lastClose;
		} else if (last) {
			state.cursor = UnixTimestamp.of(last.closeTimestamp + 1);
			state.lastClose = last.close;
		}
	}

	private _stateOf(symbol: TradingSymbol): SymbolState {
		const state = this._states.get(symbol) ?? { cursorLoaded: false, holds: 0 };
		this._states.set(symbol, state);
		return state;
	}

	/**
	 * Resumes the fetch at the newest persisted candle, so a stop longer than
	 * one fetch window leaves no gap. Unreadable: the cycle fails (logged by
	 * `executeAll`) and nothing is fetched or persisted, since a fallback fetch
	 * would store candles past the gap and hide it from the next read.
	 */
	private async _loadCursor(
		symbol: TradingSymbol,
		state: SymbolState
	): Promise<void> {
		if (state.cursorLoaded) {
			return;
		}
		// Its open time, not close + 1: the newest candle may have been stored
		// still open; fetching it again is an idempotent upsert.
		const stored = await this._deps.lastCandle({
			source: this._deps.source.id,
			symbol,
			interval: this._candleInterval,
		});
		state.cursor = stored?.openTime;
		state.lastClose = stored?.close;
		state.cursorLoaded = true;
	}
}
