import type { Signal } from "@trading-model/contracts/wire/signals";
import {
	candleSteps,
	contiguousCandles,
	FEATURE_LOOKBACK,
} from "@trading-model/model-runtime/features/feature-builder";
import { addMarketGroups } from "@trading-model/model-runtime/features/market-groups";
import {
	applySignalNorms,
	asOfSignalInputs,
	type SignalNorm,
	signalKey,
	signalNorms,
} from "@trading-model/model-runtime/features/signal-features";
import type { OrderBookSnapshot } from "@trading-model/model-runtime/model-api/scraper-client";
import { Percentage, PositiveInt } from "@trading-model/primitives/primitives";
import type { WindowSet } from "../genetic-algorithm/generation-types";
import type { MarketStep } from "../genetic-algorithm/genome";
import type { SymbolState, TradingSymbol } from "../market-data-types";

export { contiguousCandles };

export const MIN_TRAINING_STEPS = PositiveInt.of(10);

/** Default fraction of the steps held out for validation (selection). */
export const DEFAULT_VALIDATION_SPLIT = Percentage.of(0.15);

/**
 * Default fraction of the steps, the newest, held out for the final test: never
 * read by the training nor by the selection (issue #885, ADR-0068).
 */
export const DEFAULT_TEST_SPLIT = Percentage.of(0.15);

/**
 * Steps dropped at the start of each downstream segment: a step reads the
 * FEATURE_LOOKBACK candles before it, so none reads the segment before it (its
 * last fill is the first dropped step's candle).
 */
export const EMBARGO_STEPS = FEATURE_LOOKBACK;

/**
 * Whether `candleCount` candles give windows the training validator accepts.
 * A series of N candles makes N-1 steps. Walk-forward needs MIN_TRAINING_STEPS
 * per fold; otherwise the single split must leave MIN_TRAINING_STEPS to train.
 * The loop and the validator both decide through this rule.
 */
export function hasEnoughTrainingData(
	candleCount: number,
	validationSplit: number,
	walkForwardFolds: number,
	testSplit: number = DEFAULT_TEST_SPLIT
): boolean {
	const steps = candleCount - 1;
	const rest = Math.floor(steps * (1 - testSplit));
	if (steps - rest - EMBARGO_STEPS < MIN_TRAINING_STEPS) {
		return false;
	}
	if (
		walkForwardFolds >= 2 &&
		rest >= (MIN_TRAINING_STEPS + EMBARGO_STEPS) * walkForwardFolds
	) {
		return true;
	}
	// Walk-forward fallback uses DEFAULT_VALIDATION_SPLIT, as splitWalkForward does.
	const split =
		walkForwardFolds >= 2 ? DEFAULT_VALIDATION_SPLIT : validationSplit;
	const train = Math.floor(rest * (1 - split));
	return (
		train >= MIN_TRAINING_STEPS &&
		rest - train - EMBARGO_STEPS >= MIN_TRAINING_STEPS
	);
}

type Split = Pick<WindowSet, "id" | "train" | "validation">;

export class WindowSplitter {
	constructor(
		private readonly _states: Map<TradingSymbol, SymbolState>,
		/** Signal metrics fed to the network (FEATURE_SIGNAL_INPUTS); empty: market inputs only. */
		readonly signalKeys: readonly string[] = [],
		/** FEATURE_MARKET_INPUT_GROUPS (ADR-0099): higher-cadence candles and order book inputs. */
		readonly marketGroups = false
	) {}

	private readonly _books = new Map<TradingSymbol, OrderBookSnapshot[]>();

	setOrderBooks(symbol: TradingSymbol, books: OrderBookSnapshot[]): void {
		this._books.set(symbol, books);
	}

	private readonly _signals = new Map<TradingSymbol, Map<string, Signal[]>>();
	private readonly _signalNorms = new Map<
		TradingSymbol,
		Record<string, SignalNorm>
	>();

	/** The signals a symbol's steps may read; each step only sees what was observed by its close. */
	setSignals(symbol: TradingSymbol, signals: readonly Signal[]): void {
		const byKey = new Map<string, Signal[]>();
		for (const signal of signals) {
			const key = signalKey(signal);
			if (this.signalKeys.includes(key)) {
				const list = byKey.get(key);
				if (list) {
					list.push(signal);
				} else {
					byKey.set(key, [signal]);
				}
			}
		}
		this._signals.set(symbol, byKey);
	}

	/** Normalization statistics of the signal values, from the training segment of the last windows built. */
	signalNormalization(
		symbol: TradingSymbol
	): Record<string, SignalNorm> | undefined {
		return this._signalNorms.get(symbol);
	}

	/**
	 * One step per candle after the first of the last gap-free run, built from what its close knew. Its
	 * decision fills at the next candle's open (none for the last candle: it
	 * fills at its close).
	 */
	buildMarketSteps(symbol: TradingSymbol): MarketStep[] {
		const full = this._states.get(symbol);
		const state = full && {
			...full,
			candles: contiguousCandles(full.candles),
		};
		if (!state || state.candles.length < 2) {
			return [];
		}
		const steps: MarketStep[] = candleSteps(state.candles);
		if (this.signalKeys.length > 0) {
			const inputs = asOfSignalInputs(
				this._signals.get(symbol) ?? new Map(),
				this.signalKeys,
				steps.map((_step, idx) => state.candles[idx + 1].closeTimestamp)
			);
			steps.forEach((step, idx) => {
				step.features.signals = inputs[idx];
			});
		}
		if (this.marketGroups) {
			addMarketGroups(steps, state.candles, this._books.get(symbol));
		}
		return steps;
	}

	private static _nextId = 0;

	splitTrainValidation(steps: MarketStep[], validationSplit: number): Split {
		const splitIdx = Math.floor(steps.length * (1 - validationSplit));
		return {
			id: `window_${++WindowSplitter._nextId}`,
			train: steps.slice(0, splitIdx),
			validation: steps.slice(splitIdx + EMBARGO_STEPS),
		};
	}

	/**
	 * Expanding-window walk-forward: window i trains on folds 0..i-1 and
	 * validates on fold i, so validation is always out-of-sample.
	 */
	splitWalkForward(steps: MarketStep[], folds: number): Split[] {
		if (
			folds < 2 ||
			steps.length < (MIN_TRAINING_STEPS + EMBARGO_STEPS) * folds
		) {
			return [this.splitTrainValidation(steps, DEFAULT_VALIDATION_SPLIT)];
		}

		const chunkSize = Math.floor(steps.length / folds);
		const windows: Split[] = [];

		for (let fold = 1; fold < folds; fold++) {
			const trainEnd = fold * chunkSize;
			const valEnd = Math.min((fold + 1) * chunkSize, steps.length);
			windows.push({
				id: `wf_window_${++WindowSplitter._nextId}`,
				train: steps.slice(0, trainEnd),
				validation: steps.slice(trainEnd + EMBARGO_STEPS, valEnd),
			});
		}

		return windows;
	}

	getAllWindows(
		symbol: TradingSymbol,
		validationSplit: number = DEFAULT_VALIDATION_SPLIT,
		walkForwardFolds = 1,
		testSplit: number = DEFAULT_TEST_SPLIT
	): WindowSet[] | null {
		const all = this.buildMarketSteps(symbol);
		// The newest steps are cut off first: train and validation never see them.
		const testStart = Math.floor(all.length * (1 - testSplit));
		const steps = all.slice(0, testStart);
		const test = all.slice(testStart + EMBARGO_STEPS);
		if (steps.length < MIN_TRAINING_STEPS || test.length < MIN_TRAINING_STEPS) {
			return null;
		}
		const candles = contiguousCandles(this._states.get(symbol)?.candles ?? []);
		const replay = candles.length
			? {
					from: candles[0].timestamp,
					to: candles[candles.length - 1].closeTimestamp,
				}
			: undefined;
		const sets: WindowSet[] = (
			walkForwardFolds >= 2
				? this.splitWalkForward(steps, walkForwardFolds)
				: [this.splitTrainValidation(steps, validationSplit)]
		).map((ws) => ({ ...ws, test, replay }));
		return this.signalKeys.length
			? sets.map((set) => this._normalizeSignals(symbol, set))
			: sets;
	}

	/** Statistics from the training steps alone: validation and test never shape them. */
	private _normalizeSignals(symbol: TradingSymbol, set: WindowSet): WindowSet {
		const norms = signalNorms(set.train, this.signalKeys);
		this._signalNorms.set(symbol, norms);
		const apply = (steps: MarketStep[]) =>
			applySignalNorms(steps, this.signalKeys, norms);
		return {
			...set,
			train: apply(set.train),
			validation: apply(set.validation),
			test: set.test && apply(set.test),
		};
	}
}
