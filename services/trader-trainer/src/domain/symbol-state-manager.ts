import type { CandleData } from "@trading-model/contracts/market-data.types";
import {
	contiguousCandles,
	isConsistentCandle,
} from "@trading-model/model-runtime/features/feature-builder";
import { candleHandler } from "./data-handlers/candle-handler";
import type { SymbolState, TradingSymbol } from "./market-data-types";

interface SymbolStateManagerConfig {
	maxSize: number;
	maxMemoryBytes: number;
	/** Called for each candle whose low/high do not bound open/close (it is not stored). */
	onInconsistentCandle?: (symbol: TradingSymbol) => void;
}

export class SymbolStateManager {
	readonly states: Map<TradingSymbol, SymbolState> = new Map();
	/** Symbols, least recently used first (LRU). */
	private readonly _accessOrder: TradingSymbol[] = [];

	constructor(private readonly _config: SymbolStateManagerConfig) {}

	getMaxSize(): number {
		return this._config.maxSize;
	}

	private _getOrCreate(symbol: TradingSymbol): SymbolState {
		let state = this.states.get(symbol);
		if (!state) {
			state = {
				...candleHandler.createState(),
				norm: candleHandler.createNorms(),
			};
			this.states.set(symbol, state);
		}
		const idx = this._accessOrder.indexOf(symbol);
		if (idx !== -1) {
			this._accessOrder.splice(idx, 1);
		}
		this._accessOrder.push(symbol);
		return state;
	}

	addCandle(symbol: TradingSymbol, candle: CandleData): void {
		this._append(symbol, candle);
		this._evictIfNeeded();
	}

	private _append(symbol: TradingSymbol, candle: CandleData): void {
		const state = this._getOrCreate(symbol);
		if (!isConsistentCandle(candle)) {
			this._config.onInconsistentCandle?.(symbol);
		}
		const isNew = candleHandler.isNew(state, candle);
		candleHandler.mutateState(state, candle, this._config.maxSize);
		// Normes cumulées sur toutes les bougies ajoutées, sans décrément à l'éviction (maxSize).
		if (isNew) {
			candleHandler.updateNorms(state, candle);
		}
	}

	private _evictIfNeeded(): void {
		const bytes = (state?: SymbolState) =>
			state ? candleHandler.estimateMemoryBytes(state) : 0;
		let total = 0;
		for (const state of this.states.values()) {
			total += bytes(state);
		}
		while (
			total > this._config.maxMemoryBytes &&
			this._accessOrder.length > 1
		) {
			const victim = this._accessOrder.shift() as TradingSymbol;
			total -= bytes(this.states.get(victim));
			this.states.delete(victim);
		}
	}

	getSymbols(): TradingSymbol[] {
		return Array.from(this.states.keys());
	}

	/** Normalization statistics of a symbol, as every handler serializes them. */
	serializeNorms(symbol: TradingSymbol): Record<string, unknown> {
		const state = this.getSymbolState(symbol);
		return state ? candleHandler.serializeNorms(state) : {};
	}

	getSymbolState(symbol: TradingSymbol): SymbolState | undefined {
		const state = this.states.get(symbol);
		return state && { ...state };
	}

	/**
	 * Replaces the candles and their statistics: the result depends on `candles` only.
	 * The statistics are those of the candles after the last gap, the ones training
	 * normalises on (`buildMarketSteps`), so the manifest a decision continues
	 * matches the training (issue #5097).
	 */
	replaceCandles(symbol: TradingSymbol, candles: CandleData[]): void {
		const state = this._getOrCreate(symbol);
		state.candles = [];
		for (const candle of candles) {
			this._append(symbol, candle);
		}
		Object.assign(state.norm, candleHandler.createNorms());
		for (const candle of contiguousCandles(state.candles)) {
			candleHandler.updateNorms(state, candle);
		}
		this._evictIfNeeded();
	}

	getCandleCount(symbol: TradingSymbol): number {
		return this.states.get(symbol)?.candles.length ?? 0;
	}
}
