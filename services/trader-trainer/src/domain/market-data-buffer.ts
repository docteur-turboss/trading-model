import type { CandleData } from "@trading-model/contracts/market-data.types";
import type { Signal } from "@trading-model/contracts/wire/signals";
import type { MarketRecords } from "@trading-model/model-runtime/features/market-groups";
import { EvictionPolicy } from "./eviction-policy";
import type { WindowSet } from "./genetic-algorithm/generation-types";
import type { MarketStep } from "./genetic-algorithm/genome";
import {
	DEFAULT_TEST_SPLIT,
	DEFAULT_VALIDATION_SPLIT,
	WindowSplitter,
} from "./market-data/window-splitter";
import type { SymbolState, TradingSymbol } from "./market-data-types";
import { SymbolStateManager } from "./symbol-state-manager";

export interface MarketDataBufferConfig {
	maxSize?: number;
	maxMemoryBytes?: number;
	evictionPolicy?: EvictionPolicy;
	/** Signal metrics fed to the network after the market inputs (ADR-0081); empty: none. */
	signalKeys?: readonly string[];
	/** Higher-cadence candle and order book inputs (ADR-0099). */
	marketGroups?: boolean;
	/** Called for each candle dropped because low/high do not bound open/close. */
	onInconsistentCandle?: (symbol: TradingSymbol) => void;
	/** Observability hook, called with the per-symbol candle count and the symbol count. */
	onDataAdded?: (
		symbol: TradingSymbol,
		candleCount: number,
		symbolCount: number
	) => void;
}

export class MarketDataBuffer {
	private readonly _stateManager: SymbolStateManager;
	private readonly _windowSplitter: WindowSplitter;
	private readonly _onDataAdded: MarketDataBufferConfig["onDataAdded"];

	constructor(config: MarketDataBufferConfig = {}) {
		this._stateManager = new SymbolStateManager({
			maxSize: config.maxSize ?? 10000,
			maxMemoryBytes: config.maxMemoryBytes ?? 512 * 1024 * 1024,
			evictionPolicy: config.evictionPolicy ?? EvictionPolicy.None,
			onInconsistentCandle: config.onInconsistentCandle,
		});
		this._windowSplitter = new WindowSplitter(
			this._stateManager.states,
			config.signalKeys,
			config.marketGroups
		);
		this._onDataAdded = config.onDataAdded;
	}

	getMaxSize(): number {
		return this._stateManager.getMaxSize();
	}

	addCandle(symbol: TradingSymbol, candle: CandleData): void {
		this._stateManager.addCandle(symbol, candle);
		this._onDataAdded?.(
			symbol,
			this.getCandleCount(symbol),
			this.getSymbols().length
		);
	}

	/** Sets the candles of a symbol to exactly this window (stored candles, ADR-0044). */
	replaceCandles(symbol: TradingSymbol, candles: CandleData[]): void {
		this._stateManager.replaceCandles(symbol, candles);
		this._onDataAdded?.(symbol, candles.length, this.getSymbols().length);
	}

	getSymbols(): TradingSymbol[] {
		return this._stateManager.getSymbols();
	}

	getSymbolState(symbol: TradingSymbol): SymbolState | undefined {
		return this._stateManager.getSymbolState(symbol);
	}

	/** Normalization statistics of a symbol (stored with its model, ADR-0022). */
	snapshotNormalization(symbol: TradingSymbol): Record<string, unknown> {
		const signals = this._windowSplitter.signalNormalization(symbol);
		return {
			...this._stateManager.serializeNorms(symbol),
			...(signals && { signals }),
		};
	}

	get signalKeys(): readonly string[] {
		return this._windowSplitter.signalKeys;
	}

	get marketGroups(): boolean {
		return this._windowSplitter.marketGroups;
	}

	/** The records the next windows of a symbol may read (point-in-time by timestamp). */
	setMarketRecords(symbol: TradingSymbol, records: MarketRecords): void {
		this._windowSplitter.setMarketRecords(symbol, records);
	}

	/** The signals the next windows of a symbol may read (point-in-time by observedAt). */
	setSignals(symbol: TradingSymbol, signals: readonly Signal[]): void {
		this._windowSplitter.setSignals(symbol, signals);
	}

	getCandleCount(symbol: TradingSymbol): number {
		return this._stateManager.getCandleCount(symbol);
	}

	getLastCandleCloseTime(symbol: TradingSymbol): number | undefined {
		const candles = this._stateManager.getSymbolState(symbol)?.candles ?? [];
		return candles[candles.length - 1]?.closeTimestamp;
	}

	buildMarketSteps(symbol: TradingSymbol): MarketStep[] {
		return this._windowSplitter.buildMarketSteps(symbol);
	}

	getAllWindows(
		symbol: TradingSymbol,
		validationSplit: number = DEFAULT_VALIDATION_SPLIT,
		walkForwardFolds = 1,
		testSplit: number = DEFAULT_TEST_SPLIT
	): WindowSet[] | null {
		return this._windowSplitter.getAllWindows(
			symbol,
			validationSplit,
			walkForwardFolds,
			testSplit
		);
	}
}
