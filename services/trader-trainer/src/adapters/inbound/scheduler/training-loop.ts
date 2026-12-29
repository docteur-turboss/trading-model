import { normalizeError } from "@trading-model/contracts/errors";
import { getLogger } from "@trading-model/contracts/logger-registry";
import { Dimension } from "@trading-model/contracts/wire/signals";
import { signalKey } from "@trading-model/model-runtime/features/signal-features";
import { DurationMs } from "@trading-model/primitives/primitives";
import { runJob } from "@trading-model/runtime-http/correlation-id";
import { TimerHandle } from "@trading-model/runtime-http/timer-handle";
import type { Trainer } from "../../../application/trainer";
import {
	LAST_CANDLE_AGE_SECONDS,
	SIGNAL_NEWEST_AGE_SECONDS,
	SIGNAL_READ_ERRORS_TOTAL,
	SIGNAL_WINDOW_SIZE,
} from "../../../config/metrics";
import type { MarketDataBuffer } from "../../../domain/market-data-buffer";
import type { TradingSymbol } from "../../../domain/market-data-types";
import type { CandleHistoryPort } from "../../../domain/ports/candle-history.port";
import type { SignalHistoryPort } from "../../../domain/ports/signal-history.port";
import {
	assessTrainingData,
	isDataFresh,
	isTrainedOnNewestBar,
} from "../../../domain/training-eligibility";
import type { WindowingSettings } from "../../../domain/training-settings";
import type { TrainingResult } from "../../../domain/training-types";

/** Delay before a cycle that could not read the stored candles runs again (the scraper restarts with this pod). */
const UNREADABLE_RETRY_MS = DurationMs.of(60_000);

interface TrainingLoopConfig {
	symbols: TradingSymbol[];
	intervalMs: number;
	/**
	 * A symbol whose newest candle closed longer ago is not trained: during a
	 * market data outage the buffer only holds old candles (ADR-0026).
	 */
	maxDataAgeMs: number;
}

interface TrainingLoopDeps {
	trainer: Trainer;
	dataBuffer: MarketDataBuffer;
	history: CandleHistoryPort;
	windowing: WindowingSettings;
	/** Symbol to asset: only these symbols have their signal window read. */
	signals?: {
		history: SignalHistoryPort;
		assets: ReadonlyMap<TradingSymbol, string>;
		windowMs: number;
	};
	/** Symbols on daily bars: their freshness and cadence follow the series (ADR-0083). */
	daily?: ReadonlySet<TradingSymbol>;
	/** FEATURE_SHARED_TRUNK: symbols trained together in one session; absent: one symbol per session. */
	sharedTrunk?: readonly TradingSymbol[];
}

export class TrainingLoop {
	private readonly _trainingInterval = new TimerHandle();
	private readonly _unreadableRetry = new TimerHandle();
	private readonly _staleSymbols = new Set<TradingSymbol>();
	private readonly _shortSymbols = new Set<TradingSymbol>();
	/** Last refusal logged per symbol, until a session of it succeeds. */
	private readonly _refusals = new Map<TradingSymbol, string>();
	/** Position in the symbol list where the next cycle starts its scan. */
	private _nextIndex = 0;
	/** Aborted by stop(): a cycle still loading then never starts a session, even after a new start(). */
	private _run = new AbortController();
	/** Close of the newest bar each daily symbol was trained on: a series that changes once a day is not retrained before its next bar. */
	private readonly _trainedBar = new Map<TradingSymbol, number>();

	constructor(private readonly _deps: TrainingLoopDeps) {}

	start(config: TrainingLoopConfig): void {
		const { symbols, intervalMs, maxDataAgeMs } = config;
		this._run.abort();
		this._run = new AbortController();
		const { signal } = this._run;
		const runTraining = (): void => {
			// biome-ignore lint/plugin: logged by onError, inside the job context
			runJob(
				"trader-trainer.training-cycle",
				async () => {
					const unreadable = await this._runTrainingForSymbols(
						symbols,
						maxDataAgeMs,
						signal
					);
					if (unreadable && !signal.aborted) {
						this._unreadableRetry.startTimeout(
							runTraining,
							UNREADABLE_RETRY_MS
						);
					}
				},
				(err) =>
					getLogger().error("Training cycle failed", {
						error: normalizeError(err).message,
					})
			).catch(() => undefined);
		};

		runTraining();
		this._trainingInterval.startInterval(
			runTraining,
			DurationMs.of(intervalMs)
		);
	}

	/**
	 * The dataset is the stored window ending now, not what the bus delivered
	 * since this pod started (ADR-0044). False when it cannot be read.
	 */
	private async _loadStoredCandles(
		symbol: TradingSymbol,
		maxDataAgeMs: number
	): Promise<boolean> {
		try {
			const now = Date.now();
			// A late minute symbol with a filled buffer is left as is: one light read instead of the full window.
			// An empty buffer is loaded anyway, so the staleness alert still has a last candle.
			if (
				!this._deps.daily?.has(symbol) &&
				this._deps.dataBuffer.getLastCandleCloseTime(symbol) !== undefined &&
				(await this._deps.history.newestClose(symbol, now, maxDataAgeMs)) ===
					undefined
			) {
				return true;
			}
			const candles = await this._deps.history.loadWindow(
				symbol,
				now,
				this._deps.dataBuffer.getMaxSize()
			);
			this._deps.dataBuffer.replaceCandles(symbol, candles);
			if (this._deps.dataBuffer.marketGroups && candles[0]) {
				this._deps.dataBuffer.setMarketRecords(
					symbol,
					await this._deps.history.marketRecords(
						symbol,
						candles[0].timestamp,
						now
					)
				);
			}
			return true;
		} catch (err) {
			getLogger().error("Stored market data unreadable: symbol skipped", {
				context: { symbol },
				error: normalizeError(err).message,
			});
			return false;
		}
	}

	/**
	 * Measures the signals a session could use and hands them to the buffer,
	 * which builds the network's signal inputs from them (FEATURE_SIGNAL_INPUTS).
	 * A failed read is counted and the session goes on without them.
	 */
	private async _observeSignals(symbol: TradingSymbol): Promise<void> {
		const assetId = this._deps.signals?.assets.get(symbol);
		if (!(this._deps.signals && assetId)) {
			return;
		}
		const now = Date.now();
		try {
			// The signal range starts at the first loaded candle: no bar of the session is left without signals.
			const from =
				this._deps.dataBuffer.getSymbolState(symbol)?.candles[0]?.timestamp ??
				now;
			const signals = await this._deps.signals.history.loadWindow(
				assetId,
				from,
				now
			);
			this._deps.dataBuffer.setSignals(symbol, signals, { assetId, from });
			const found = new Set(signals.map(signalKey));
			const missing = this._deps.dataBuffer.signalKeys.filter(
				(key) => !found.has(key)
			);
			if (missing.length > 0) {
				getLogger().warn("Configured signal keys found no signal: zeros", {
					context: { symbol, assetId, keys: missing },
				});
			}
			for (const dimension of Dimension.options) {
				const labels = { symbol, dimension };
				const observed = signals
					.filter((signal) => signal.dimension === dimension)
					.map((signal) => Date.parse(signal.observedAt));
				SIGNAL_WINDOW_SIZE.set(labels, observed.length);
				if (observed.length > 0) {
					SIGNAL_NEWEST_AGE_SECONDS.set(
						labels,
						(now - observed.reduce((max, at) => Math.max(max, at))) / 1000
					);
				} else {
					SIGNAL_NEWEST_AGE_SECONDS.remove(labels);
				}
			}
			getLogger().info("Signal window read", {
				context: { symbol, assetId, signals: signals.length },
			});
		} catch (err) {
			SIGNAL_READ_ERRORS_TOTAL.inc({ symbol });
			this._deps.dataBuffer.setSignals(symbol, []);
			getLogger().error("Signals unreadable: session trains without them", {
				context: { symbol, assetId },
				error: normalizeError(err).message,
			});
		}
	}

	private _hasEnoughData(symbol: TradingSymbol): boolean {
		const { count, enough } = assessTrainingData(
			this._deps.dataBuffer.getSymbolState(symbol)?.candles ?? [],
			this._deps.windowing
		);
		if (enough) {
			this._shortSymbols.delete(symbol);
		} else if (!this._shortSymbols.has(symbol)) {
			this._shortSymbols.add(symbol);
			getLogger().warn("Not enough contiguous candles: training paused", {
				context: { symbol, contiguousCandles: count },
			});
		}
		return enough;
	}

	private _isTrainedOnNewestBar(symbol: TradingSymbol): boolean {
		return isTrainedOnNewestBar(
			this._deps.daily?.has(symbol) === true,
			this._trainedBar.get(symbol),
			this._deps.dataBuffer.getLastCandleCloseTime(symbol)
		);
	}

	private _hasFreshData(symbol: TradingSymbol, maxDataAgeMs: number): boolean {
		const lastClose = this._deps.dataBuffer.getLastCandleCloseTime(symbol);
		if (lastClose === undefined) {
			return false;
		}
		const ageMs = Date.now() - lastClose;
		LAST_CANDLE_AGE_SECONDS.set({ symbol }, ageMs / 1000);
		const fresh = isDataFresh(
			ageMs,
			this._deps.daily?.has(symbol) === true,
			maxDataAgeMs
		);
		// Logs only transitions, not every cycle of a long outage.
		const wasStale = this._staleSymbols.has(symbol);
		if (!(fresh || wasStale)) {
			this._staleSymbols.add(symbol);
			getLogger().warn("Market data is stale: training paused", {
				context: { symbol, lastCandleClose: lastClose },
			});
		} else if (fresh && wasStale) {
			this._staleSymbols.delete(symbol);
			getLogger().info("Market data is fresh again: training resumed", {
				context: { symbol },
			});
		}
		return fresh;
	}

	/**
	 * Trains one eligible symbol per cycle, round-robin: the scan starts after
	 * the last symbol trained, so every eligible symbol gets its turn and one
	 * that keeps failing cannot hold the loop. True when no session started
	 * and the stored candles of a symbol could not be read.
	 */
	private async _runTrainingForSymbols(
		symbols: TradingSymbol[],
		maxDataAgeMs: number,
		stopped: AbortSignal
	): Promise<boolean> {
		// Not awaited: a slow bus must not delay the cycle; republishPending never rejects.
		void this._deps.trainer.republishPending();
		if (this._deps.trainer.isTraining()) {
			return false;
		}
		let unreadable = false;
		for (let offset = 0; offset < symbols.length; offset++) {
			const index = (this._nextIndex + offset) % symbols.length;
			const symbol = symbols[index];
			const loaded = await this._loadStoredCandles(symbol, maxDataAgeMs);
			if (stopped.aborted) {
				return false;
			}
			unreadable ||= !loaded;
			if (loaded && this._isReady(symbol, maxDataAgeMs)) {
				// Advance before training: a rejected train() still passes the turn.
				this._nextIndex = (index + 1) % symbols.length;
				await this._trainReady(symbol, maxDataAgeMs, stopped);
				return false;
			}
		}
		return unreadable;
	}

	/** Trains `symbol`, with the eligible symbols of its group under FEATURE_SHARED_TRUNK. */
	private async _trainReady(
		symbol: TradingSymbol,
		maxDataAgeMs: number,
		stopped: AbortSignal
	): Promise<void> {
		const group = this._deps.sharedTrunk?.includes(symbol)
			? await this._eligibleGroup(symbol, maxDataAgeMs)
			: [symbol];
		await Promise.all(group.map((member) => this._observeSignals(member)));
		// No await between this check and train(): stopTraining() then sees the session.
		if (stopped.aborted) {
			return;
		}
		const bars = group.map((member) =>
			this._deps.dataBuffer.getLastCandleCloseTime(member)
		);
		const result =
			group.length > 1
				? await this._deps.trainer.trainGroup(group)
				: await this._deps.trainer.train(symbol);
		this._reportRefusalChange(result, group);
		for (const [i, member] of group.entries()) {
			if (
				this._deps.daily?.has(member) &&
				result.success &&
				bars[i] !== undefined
			) {
				this._trainedBar.set(member, bars[i] as number);
			}
		}
	}

	/** A refusal repeated every cycle is logged once. */
	private _reportRefusalChange(
		result: TrainingResult,
		group: readonly TradingSymbol[]
	): void {
		if (result.success) {
			for (const member of group) {
				this._refusals.delete(member);
			}
		} else if (this._refusals.get(result.symbol) !== result.error.message) {
			this._refusals.set(result.symbol, result.error.message);
			getLogger().warn("Training refused or failed", {
				context: { symbol: result.symbol },
				error: result.error.message,
			});
		}
	}

	private _isReady(symbol: TradingSymbol, maxDataAgeMs: number): boolean {
		// Not short-circuited: a series cut short by a gap must still feed the staleness alert.
		const fresh = this._hasFreshData(symbol, maxDataAgeMs);
		return (
			this._hasEnoughData(symbol) &&
			fresh &&
			!this._isTrainedOnNewestBar(symbol)
		);
	}

	/** `symbol` and the other eligible symbols of its shared-trunk group. */
	private async _eligibleGroup(
		symbol: TradingSymbol,
		maxDataAgeMs: number
	): Promise<TradingSymbol[]> {
		const others = (this._deps.sharedTrunk ?? []).filter(
			(member) => member !== symbol
		);
		const group = [symbol];
		// One read at a time: the group never loads several full windows at once.
		for (const other of others) {
			if (
				(await this._loadStoredCandles(other, maxDataAgeMs)) &&
				this._isReady(other, maxDataAgeMs)
			) {
				group.push(other);
			}
		}
		return group;
	}

	/**
	 * Stops scheduling, then ends the session in flight early and waits until
	 * its model is stored and published (ADR-0044).
	 */
	async stop(): Promise<void> {
		this._run.abort();
		this._trainingInterval.stop();
		this._unreadableRetry.stop();
		await this._deps.trainer.stopTraining();
	}
}
