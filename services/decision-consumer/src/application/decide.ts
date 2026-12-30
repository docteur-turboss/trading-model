import type { AllocationDecided } from "@trading-model/contracts/decision-events";
import { normalizeError } from "@trading-model/contracts/errors";
import { getLogger } from "@trading-model/contracts/logger-registry";
import {
	ALLOCATOR_MODEL_SYMBOL,
	type Intent,
	type IntentResult,
} from "@trading-model/contracts/order-intent";
import { expectedInputDim } from "@trading-model/model-runtime/agent/decision-events";
import { isConsistentCandle } from "@trading-model/model-runtime/features/feature-builder";
import { MARKET_LOOKBACK_BARS } from "@trading-model/model-runtime/features/market-groups";
import {
	manifestSignals,
	type SignalSeries,
	unfedInputs,
} from "@trading-model/model-runtime/features/signal-features";
import type { ScraperClient } from "@trading-model/model-runtime/model-api/scraper-client";
import type { ModelArtifactReader } from "@trading-model/model-runtime/model-artifact-reader";
import {
	isSupportedInterval,
	type ModelManifest,
	verifyModel,
} from "@trading-model/model-runtime/model-manifest";
import { decideOnLastBar } from "@trading-model/model-runtime/replay";
import type { SignalHistoryPort } from "@trading-model/model-runtime/signals/scraper-signal-history";
import type { DurationMs } from "@trading-model/primitives/primitives";
import { DAY_MS } from "@trading-model/primitives/time";
import { startJobLoop } from "@trading-model/runtime-http/timer-handle";
import {
	DECISION_BAR_TO_SEND_SECONDS,
	DECISION_INTENTS_TOTAL,
	DECISION_PASS_DURATION_SECONDS,
	DECISION_SKIPPED_TOTAL,
	DECISION_TARGET_SHORTFALL_TOTAL,
} from "../config/metrics";
import {
	decisionId,
	floor8,
	type Held,
	type HighWater,
	holdReason,
	MIN_GAP_FRACTION,
	nextHighWater,
	type OrderLimits,
	type PromotedModel,
	sized,
	sliceSize,
} from "../domain/decision";
import type { EngineState } from "../domain/engine-state";

import {
	type Hierarchy,
	hierarchySignals,
	hierarchySymbols,
	loadHierarchy,
	type SignalSpec,
	targetShares,
	WeightsRefusedError,
} from "./hierarchy";

type Trainer = Pick<ModelArtifactReader<ModelManifest>, "manifest" | "weights">;
type Scraper = Pick<ScraperClient, "candles" | "marketRecords">;
type Signals = Pick<SignalHistoryPort, "loadWindow">;

interface Risk {
	position(symbol: string): Promise<Held>;
	send(intent: Intent): Promise<IntentResult>;
}

interface Audit {
	promotionLoaded(fields: PromotedModel & { sha256: string }): Promise<void>;
	allocationDecided(fields: AllocationDecided): Promise<void>;
}

interface Loaded {
	manifest: ModelManifest;
	weights: Float32Array;
	replay: NonNullable<ModelManifest["replay"]>;
	/** The model reads the market groups (ADR-0099). */
	marketGroups: boolean;
	/** The model has signal inputs (ADR-0081 §5). */
	signals?: SignalSpec;
}

/** Total deadline of one scraper read; the heavy routes' SQL `MAX_EXECUTION_TIME` is the same 10 s, so a retry never doubles a query. */
const SCRAPER_READ_TIMEOUT_MS = 10_000;
/** Signals read before a decision: the 30 days the trainer's session read (ADR-0081 §5). */
const SIGNAL_WINDOW_MS = 30 * DAY_MS;
/** Models decided at once in a pass. */
const DECISION_CONCURRENCY = 4;

// The two rejecting statuses of `OrderStatus`: pre-trade checks, and the broker.
const REJECTIONS = new Set(["rejected", "broker_rejected"]);

interface Deps {
	promoted: readonly PromotedModel[];
	trainer: Trainer;
	scraper: Scraper;
	signals: Signals;
	risk: Risk;
	audit: Audit;
	/** Keeps the last decision for `GET /engine`. */
	engine: Pick<EngineState, "record">;
	/** Bars of the window the model decides on (features normalise from its first bar). */
	windowBars: number;
	/** FEATURE_TRAINED_DECISION_BARS: no intent on a bar the model does not decide on. */
	trainedBarsOnly?: boolean;
	/** Capital of risk-execution (`RISK_ALLOCATED_CAPITAL`): orders are sized on it, not on the manifest's simulated cash. */
	allocatedCapital: number;
	/** FEATURE_HIERARCHY_DECISIONS: the promoted `allocator.default` decides its assets from the hierarchy, `highWater` keeps its drawdown peak. */
	highWater?: {
		read(version: string): Promise<HighWater | undefined>;
		update(version: string, state: HighWater): Promise<number>;
	};
	/** Per-order caps of risk-execution (same limits): a larger gap is split into several orders. */
	orderLimits: OrderLimits;
	now?: () => number;
}

/** The dependencies of a pass and the state it keeps between passes. */
interface Ctx {
	deps: Deps;
	now: () => number;
	loaded: Map<string, Loaded>;
	hierarchies: Map<string, Hierarchy>;
	/** Symbol -> promoted version refused at load: not read again until a new version is promoted. */
	refused: Map<string, string>;
	audited: Set<string>;
	decided: Map<string, number>;
	/** Symbol -> slices already taken by risk-execution on a bar: a retry of the same bar goes on at the next rank. */
	slicesSent: Map<string, { bar: number; count: number }>;
	/** Symbol -> last skip logged, cleared by a decision. */
	skipped: Map<string, string>;
}

/** Counts why a model did not decide; logs and answers true only when that changes. */
function skip(ctx: Ctx, model: PromotedModel, reason: string): boolean {
	// The label keeps the motive up to its `:` (`signals-incomplete`); the detail names a signal key, the log has it.
	DECISION_SKIPPED_TOTAL.inc({ reason: reason.split(":")[0] });
	// No error message in the key: it carries the candle window URL, new at every bar.
	const state = `${model.version}:${reason}`;
	if (ctx.skipped.get(model.symbol) === state) {
		return false;
	}
	ctx.skipped.set(model.symbol, state);
	getLogger().warn("Promoted model skipped", { ...model, reason });
	return true;
}

const lastClosedBar = (ctx: Ctx, symbol: string, ms: number) => {
	const bar = Math.floor(ctx.now() / ms) * ms - ms;
	return (ctx.decided.get(symbol) ?? 0) >= bar ? undefined : bar;
};

function markDecided(ctx: Ctx, symbol: string, bar: number) {
	ctx.decided.set(symbol, bar);
	ctx.skipped.delete(symbol);
}

async function auditOnce(ctx: Ctx, model: PromotedModel, sha256: string) {
	if (!ctx.audited.has(model.symbol)) {
		await ctx.deps.audit.promotionLoaded({ ...model, sha256 });
		ctx.audited.add(model.symbol);
	}
}

async function load(
	ctx: Ctx,
	model: PromotedModel
): Promise<Loaded | undefined> {
	if (ctx.refused.get(model.symbol) === model.version) {
		return undefined;
	}
	const known = ctx.loaded.get(model.symbol);
	if (known) {
		return known;
	}
	const refuse = (reason: string): void => {
		ctx.refused.set(model.symbol, model.version);
		skip(ctx, model, reason);
	};
	const manifest = await ctx.deps.trainer.manifest(model.symbol, model.version);
	// Eligible only: a promotion of a non-admissible model decides nothing (ADR-0069, ADR-0049 §1.4).
	if (manifest.admission?.admissible !== true) {
		refuse("not-admissible");
		return undefined;
	}
	const { replay } = manifest;
	if (replay === undefined || !isSupportedInterval(replay.intervalMs)) {
		refuse("unsupported-interval");
		return undefined;
	}
	const signals = manifestSignals(manifest);
	if (typeof signals === "string") {
		refuse(signals);
		return undefined;
	}
	const market = expectedInputDim(
		manifest.genome.rl.horizon,
		manifest.features?.fields
	);
	const { marketGroups } = market;
	if (
		unfedInputs(manifest.genome.network.inputDim, market.dim, signals?.keys)
	) {
		refuse("incompatible-features");
		return undefined;
	}
	const weights = await ctx.deps.trainer.weights(model.symbol, model.version);
	try {
		verifyModel({ model, manifest, weights: weights.bytes });
	} catch (error) {
		getLogger().error("Promoted model weights refused", { ...model, error });
		refuse("weights-refused");
		return undefined;
	}
	const value = {
		manifest,
		// A copy: float32 needs 4-byte alignment, a Buffer slice may not have it.
		weights: new Float32Array(new Uint8Array(weights.bytes).buffer),
		replay,
		marketGroups,
		signals,
	};
	ctx.loaded.set(model.symbol, value);
	return value;
}

/** Signals of `spec` up to the close of `bar`; a failed read is logged and answers undefined: the caller skips the bar. */
async function readSignals(
	ctx: Ctx,
	model: PromotedModel,
	spec: SignalSpec,
	end: number
): Promise<SignalSeries | undefined> {
	try {
		const { keys, norms, assetId } = spec;
		return {
			keys,
			norms,
			signals: await ctx.deps.signals.loadWindow(
				assetId,
				end - SIGNAL_WINDOW_MS,
				end
			),
		};
	} catch (error) {
		getLogger().warn("Signals unreadable", {
			...model,
			error: normalizeError(error),
		});
		return undefined;
	}
}

const MAX_CONSECUTIVE_DUPLICATES = 20;

/** Sends the slices of one order; answers the quantity risk-execution did not take, why, and whether it took any slice. */
async function sendSlices(
	ctx: Ctx,
	model: PromotedModel,
	{ symbol, bar, price }: { symbol: string; bar: number; price: number },
	side: Intent["side"],
	quantity: number
): Promise<{ remaining: number; reason: string; taken: boolean }> {
	const slice = sliceSize(ctx.deps, symbol, price);
	// A cap rounded down to 0 sends nothing: Intent.parse would refuse a zero quantity on every pass.
	let remaining = slice > 0 ? quantity : 0;
	const done = ctx.slicesSent.get(symbol);
	let rank = done?.bar === bar ? done.count : 0;
	let reason = "";
	let taken = false;
	let duplicates = 0;
	while (remaining > 0) {
		const part = Math.min(remaining, slice);
		const sent = await ctx.deps.risk.send({
			decisionId: decisionId(symbol, bar, rank++),
			symbol,
			side,
			quantity: part,
			referencePrice: price,
			// Decision time, not the bar close: a daily bar lands ~1 h 30 after its close (ADR-0087 §5).
			referenceAt: ctx.now(),
			// Equal slices would be duplicates for risk-execution.
			allowRepeat: rank > 1 ? true : undefined,
			model,
		});
		// A duplicate id means risk-execution already took the intent (an answer lost to our timeout):
		// success, unless it says that first order was rejected.
		let result = sent;
		// A duplicate the position already counts (restart mid-bar) must not shrink the gap: next rank.
		const duplicate = sent.reason === "duplicate_client_order_id";
		if (duplicate) {
			const { original } = sent;
			result =
				original && REJECTIONS.has(original.status)
					? { ...sent, status: original.status, reason: original.reason }
					: { ...sent, status: "received", reason: undefined };
		}
		DECISION_INTENTS_TOTAL.inc({
			outcome: result.status,
			reason: result.reason ?? "",
		});
		if (REJECTIONS.has(result.status)) {
			getLogger().warn("Intent rejected by risk-execution", {
				...model,
				decisionId: result.clientOrderId,
				reason: result.reason,
			});
			reason = result.reason ?? result.status;
			break;
		}
		taken = true;
		if (!duplicate) {
			remaining = floor8(remaining - part);
			duplicates = 0;
		} else if (++duplicates >= MAX_CONSECUTIVE_DUPLICATES) {
			// Bounded: the next bar recomputes the gap.
			reason = sent.reason ?? "";
			break;
		}
		ctx.slicesSent.set(symbol, { bar, count: rank });
	}
	return { remaining, reason, taken };
}

/**
 * Target position (ADR-0087 §3): the order is the gap to the real position, a sale never exceeds
 * it, a buy fits in what is left of the exposure cap. A failed read throws: no intent, retried next pass.
 * Answers the part of the gap that did not go out, and why; `sent` when some of it went out.
 */
async function trade(
	ctx: Ctx,
	model: PromotedModel,
	order: {
		symbol: string;
		bar: number;
		intervalMs: number;
		position: number;
		price: number;
		manifest: ModelManifest;
	}
): Promise<{ shortfall: number; reason: string; sent: boolean }> {
	const { symbol, bar, price, position } = order;
	const held = await ctx.deps.risk.position(symbol);
	// Open orders count as filled (ADR-0087 §3).
	const gap = position - (held.quantity + held.openBuy - held.openSell);
	const side = gap > 0 ? "buy" : "sell";
	const quantity = sized(
		{ side, quantity: Math.abs(gap) },
		held,
		price,
		order.manifest,
		ctx.deps.allocatedCapital,
		ctx.deps.orderLimits.priceBandPct
	);
	// A target of zero closes the position whatever its size.
	const minQuantity =
		position === 0 ? 0 : (ctx.deps.allocatedCapital * MIN_GAP_FRACTION) / price;
	if (!(quantity > 0 && quantity >= minQuantity)) {
		const reason = holdReason(gap, minQuantity);
		DECISION_INTENTS_TOTAL.inc({ outcome: "hold", reason });
		// The published asset needs a reason; the metric keeps its label.
		return { shortfall: 0, reason: reason || "at-target", sent: false };
	}
	DECISION_BAR_TO_SEND_SECONDS.observe(
		(ctx.now() - bar - order.intervalMs) / 1000
	);
	const sent = await sendSlices(ctx, model, order, side, quantity);
	return {
		shortfall: floor8(Math.abs(gap) - quantity + sent.remaining),
		reason: sent.reason || "sized",
		sent: sent.taken,
	};
}

async function decide(
	ctx: Ctx,
	model: PromotedModel,
	current: Loaded
): Promise<void> {
	const { manifest, replay } = current;
	const { intervalMs } = replay;
	const bar = lastClosedBar(ctx, model.symbol, intervalMs);
	if (bar === undefined) {
		return;
	}
	const read = (from: number) =>
		ctx.deps.scraper.candles(
			model.symbol,
			from,
			bar + intervalMs,
			intervalMs,
			AbortSignal.timeout(SCRAPER_READ_TIMEOUT_MS)
		);
	// The bar alone first: while it is not in, a pass does not read the whole window.
	if ((await read(bar)).length === 0) {
		skip(ctx, model, "missing-bar");
		return;
	}
	// The market groups need their fixed history whatever the window (one-minute models only have them).
	const bars =
		current.marketGroups && intervalMs === 60_000
			? Math.max(ctx.deps.windowBars, MARKET_LOOKBACK_BARS)
			: ctx.deps.windowBars;
	const from = bar - bars * intervalMs;
	const [candles, records, signals] = await Promise.all([
		read(from),
		current.marketGroups
			? ctx.deps.scraper.marketRecords(
					model.symbol,
					from,
					bar + intervalMs,
					AbortSignal.timeout(SCRAPER_READ_TIMEOUT_MS)
				)
			: undefined,
		current.signals &&
			readSignals(ctx, model, current.signals, bar + intervalMs),
	]);
	if (current.signals && !signals) {
		skip(ctx, model, "signals-unavailable");
		return;
	}
	const decision = decideOnLastBar({
		genome: manifest.genome,
		weights: current.weights,
		simulator: {
			...replay.simulator,
			initialCash: ctx.deps.allocatedCapital,
			maxExposureFraction: manifest.riskLimits?.maxExposureFraction,
		},
		candles,
		records,
		signals,
		normalization: manifest.normalization,
	});
	// Too few bars after the last gap, or the bar is not usable: try again on the next pass.
	if (!decision || decision.barTimestamp !== bar) {
		skip(
			ctx,
			model,
			candles.every(isConsistentCandle) ? "gap" : "inconsistent-bar"
		);
		return;
	}
	if (ctx.deps.trainedBarsOnly && !decision.decisionBar) {
		markDecided(ctx, model.symbol, bar);
		return;
	}
	await trade(ctx, model, {
		symbol: model.symbol,
		bar,
		intervalMs,
		position: decision.position,
		price: decision.price,
		manifest,
	});
	markDecided(ctx, model.symbol, bar);
}

/**
 * One bar of the allocator (ADR-0076 §8): the target shares of `replaySectors` over the window, times
 * the allocated capital, become orders per asset. Decides every bar, as in training. No peak
 * (Redis lost it): no decision. risk-execution stays the authority: what it cuts is counted.
 */
async function decideHierarchy(
	ctx: Ctx,
	model: PromotedModel,
	hierarchy: Hierarchy,
	highWater: NonNullable<Deps["highWater"]>
): Promise<void> {
	const { intervalMs } = hierarchy.replay;
	const bar = lastClosedBar(ctx, model.symbol, intervalMs);
	if (bar === undefined) {
		return;
	}
	const assets = hierarchy.sectors.flatMap((sector) => sector.assets);
	// As for one model: the market groups need their fixed history (one-minute analysts only have them).
	const bars =
		assets.some((asset) => asset.marketGroups) && intervalMs === 60_000
			? Math.max(ctx.deps.windowBars, MARKET_LOOKBACK_BARS)
			: ctx.deps.windowBars;
	const from = bar - bars * intervalMs;
	const timeout = () => AbortSignal.timeout(SCRAPER_READ_TIMEOUT_MS);
	const read = await Promise.all(
		hierarchySymbols(hierarchy).map(
			async (symbol, idx) =>
				[
					symbol,
					...(await Promise.all([
						ctx.deps.scraper.candles(
							symbol,
							from,
							bar + intervalMs,
							intervalMs,
							timeout()
						),
						assets[idx].marketGroups
							? ctx.deps.scraper.marketRecords(
									symbol,
									from,
									bar + intervalMs,
									timeout()
								)
							: undefined,
					])),
				] as const
		)
	);
	const candles = new Map(read.map(([symbol, rows]) => [symbol, rows]));
	const records = new Map(
		read.flatMap(([symbol, , groups]) => (groups ? [[symbol, groups]] : []))
	);
	// Every asset must have the bar: replaySectors plays the bars they all share.
	if (
		[...candles.values()].some(
			(rows) => rows[rows.length - 1]?.timestamp !== bar
		)
	) {
		skip(ctx, model, "missing-bar");
		return;
	}
	const loaded = await Promise.all(
		hierarchySignals(hierarchy).map(
			async ({ symbol, spec }) =>
				[symbol, await readSignals(ctx, model, spec, bar + intervalMs)] as const
		)
	);
	if (loaded.some(([, series]) => !series)) {
		skip(ctx, model, "signals-unavailable");
		return;
	}
	const signals = new Map(loaded as [string, SignalSeries][]);
	const start = await highWater.read(model.version);
	if (start === undefined) {
		skip(ctx, model, "high-water-lost");
		return;
	}
	const { shares, sectors, analysts, timestamp, growth } = targetShares({
		hierarchy,
		candles,
		capital: ctx.deps.allocatedCapital,
		signals,
		records,
		...start,
	});
	// replaySectors cleans the candles: its last bar may be an earlier one.
	if (timestamp !== bar) {
		skip(ctx, model, "inconsistent-bar");
		return;
	}
	if (growth === undefined) {
		skip(ctx, model, "high-water-lost");
		return;
	}
	// Bars after start.bar only: a replica that ran this bar first already stored its equity.
	await highWater.update(model.version, nextHighWater(start, bar, growth));
	const decided = [];
	for (const { symbol, share } of shares) {
		const rows = candles.get(symbol) ?? [];
		const price = Number(rows[rows.length - 1]?.close);
		const { shortfall, reason, sent } = await trade(ctx, model, {
			symbol,
			bar,
			intervalMs,
			position: (share * ctx.deps.allocatedCapital) / price,
			price,
			manifest: hierarchy.manifest,
		});
		if (shortfall > 0) {
			DECISION_TARGET_SHORTFALL_TOTAL.inc({ reason });
			getLogger().warn("Target not reached", {
				...model,
				symbol,
				share,
				shortfall,
				reason,
			});
		}
		decided.push({ symbol, share, ...(!sent && { reason }) });
	}
	markDecided(ctx, model.symbol, bar);
	const event = {
		...model,
		bar,
		sectors,
		assets: decided,
		cash: 1 - shares.reduce((sum, { share }) => sum + share, 0),
		analysts,
	};
	ctx.deps.engine.record(event, ctx.now(), {
		intervalMs,
		candles,
		bounds: new Map(
			hierarchySymbols(hierarchy).map((symbol, idx) => [
				symbol,
				assets[idx].analyst.genome.analyst?.bounds ?? [],
			])
		),
	});
	// Not awaited: a bus down neither blocks nor delays the next decision; the bar is not decided again.
	ctx.deps.audit.allocationDecided(event).catch((error: unknown) => {
		getLogger().warn("Allocation decision not published", {
			...model,
			bar,
			error: normalizeError(error),
		});
	});
}

/** Loads, audits (fail closed) and decides the allocator; its symbols join `covered` once loaded, even if the bar then fails. */
async function runAllocator(
	ctx: Ctx,
	model: PromotedModel,
	highWater: NonNullable<Deps["highWater"]>,
	covered: Set<string>
) {
	let hierarchy = ctx.hierarchies.get(model.symbol);
	if (!hierarchy) {
		if (ctx.refused.get(model.symbol) === model.version) {
			return;
		}
		const result = await loadHierarchy(ctx.deps.trainer, model).catch(
			(error: unknown) => {
				if (!(error instanceof WeightsRefusedError)) {
					throw error;
				}
				getLogger().error("Promoted model weights refused", {
					...model,
					error,
				});
				return "weights-refused";
			}
		);
		if (typeof result === "string") {
			ctx.refused.set(model.symbol, model.version);
			skip(ctx, model, result);
			return;
		}
		hierarchy = result;
		ctx.hierarchies.set(model.symbol, hierarchy);
	}
	for (const symbol of hierarchySymbols(hierarchy)) {
		covered.add(symbol);
	}
	await auditOnce(ctx, model, hierarchy.manifest.weights.sha256);
	await decideHierarchy(ctx, model, hierarchy, highWater);
}

/**
 * One pass over the promoted models (ADR-0087). Per model: load it once (manifest
 * `admissible`, sha256 checks), audit its promotion (fail closed: no decision
 * before the event is on the bus), then decide on the last closed bar once. A
 * failure of one model never stops the others and never sends an intent.
 */
export function createDecisionTick(deps: Deps) {
	const ctx: Ctx = {
		deps,
		now: deps.now ?? Date.now,
		loaded: new Map(),
		hierarchies: new Map(),
		refused: new Map(),
		audited: new Set(),
		decided: new Map(),
		slicesSent: new Map(),
		skipped: new Map(),
	};
	return async (): Promise<void> => {
		const end = DECISION_PASS_DURATION_SECONDS.startTimer();
		const { highWater } = deps;
		const guarded = async (model: PromotedModel, run: () => Promise<void>) => {
			try {
				await run();
			} catch (error) {
				if (skip(ctx, model, "error")) {
					getLogger().error("Decision failed", {
						...model,
						error: normalizeError(error),
					});
				}
			}
		};
		// An asset the hierarchy decides is not decided again by its own model on the bar.
		const covered = new Set<string>();
		for (const model of deps.promoted) {
			if (highWater && model.symbol === ALLOCATOR_MODEL_SYMBOL) {
				await guarded(model, () =>
					runAllocator(ctx, model, highWater, covered)
				);
			}
		}
		// Models of one symbol stay in order (its sends and `decided` mark); symbols run in parallel.
		const bySymbol = new Map<string, PromotedModel[]>();
		for (const model of deps.promoted) {
			if (highWater && model.symbol === ALLOCATOR_MODEL_SYMBOL) {
				continue;
			}
			if (covered.has(model.symbol)) {
				skip(ctx, model, "covered-by-hierarchy");
				continue;
			}
			bySymbol.set(model.symbol, [
				...(bySymbol.get(model.symbol) ?? []),
				model,
			]);
		}
		const queue = [...bySymbol.values()];
		const worker = async () => {
			for (let group = queue.shift(); group; group = queue.shift()) {
				for (const model of group) {
					await guarded(model, async () => {
						const current = await load(ctx, model);
						if (!current) {
							return;
						}
						await auditOnce(ctx, model, current.manifest.weights.sha256);
						await decide(ctx, model, current);
					});
				}
			}
		};
		await Promise.all(
			Array.from(
				{ length: Math.min(DECISION_CONCURRENCY, queue.length) },
				worker
			)
		);
		end();
	};
}

/** Runs `tick` every `intervalMs`, one pass at a time; the stop resolves once the pass in flight ends. */
export function startDecisionLoop(
	tick: () => Promise<unknown>,
	intervalMs: DurationMs
): () => Promise<void> {
	return startJobLoop("decision-consumer.tick", tick, intervalMs, (error) => {
		DECISION_SKIPPED_TOTAL.inc({ reason: "error" });
		getLogger().error("decision pass failed", {
			error: normalizeError(error),
		});
	});
}
