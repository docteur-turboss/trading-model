import { normalizeError } from "@trading-model/contracts/errors";
import { getLogger } from "@trading-model/contracts/logger-registry";
import {
	type Intent,
	worstPriceFactor,
} from "@trading-model/contracts/order-intent";
import { marketInputDim } from "@trading-model/model-runtime/agent/decision-events";
import { DEFAULT_MAX_EXPOSURE_FRACTION } from "@trading-model/model-runtime/env/wallet-config";
import {
	MARKET_GROUP_FIELDS,
	MARKET_LOOKBACK_BARS,
} from "@trading-model/model-runtime/features/market-groups";
import type { ScraperClient } from "@trading-model/model-runtime/model-api/scraper-client";
import type { ModelArtifactReader } from "@trading-model/model-runtime/model-artifact-reader";
import {
	isSupportedInterval,
	type ModelManifest,
	verifyModel,
} from "@trading-model/model-runtime/model-manifest";
import { decideOnLastBar } from "@trading-model/model-runtime/replay";
import type { DurationMs } from "@trading-model/primitives/primitives";
import { startJobLoop } from "@trading-model/runtime-http/timer-handle";
import {
	DECISION_BAR_TO_SEND_SECONDS,
	DECISION_INTENTS_TOTAL,
	DECISION_PASS_DURATION_SECONDS,
	DECISION_SKIPPED_TOTAL,
} from "../config/metrics";
import {
	decisionId,
	type orderLimitsFromEnv,
	type PromotedModel,
} from "../domain/decision";

type Trainer = Pick<ModelArtifactReader<ModelManifest>, "manifest" | "weights">;
type Scraper = Pick<ScraperClient, "candles" | "marketRecords">;

interface Risk {
	/** Executed position, and the quantities its open orders may still fill. */
	position(
		symbol: string
	): Promise<{ quantity: number; openBuy: number; openSell: number }>;
	send(intent: Intent): Promise<{
		status: string;
		clientOrderId: string;
		reason?: string;
		original?: { status: string; reason?: string };
	}>;
}

interface Audit {
	promotionLoaded(fields: PromotedModel & { sha256: string }): Promise<void>;
}

interface Loaded {
	manifest: ModelManifest;
	weights: Float32Array;
	intervalMs: number;
	/** The model reads the market groups (ADR-0099). */
	marketGroups: boolean;
}

const floor8 = (value: number): number => Math.floor(value * 1e8 + 1e-8) / 1e8;

/**
 * Order quantity bounded by the real position net of open sells (sale) or the room left under the exposure cap,
 * open buys included (buy), 8 decimals.
 * A buy is valued at the worst price risk-execution can check: market up to reference / (1 - band), limit band above it.
 */
function sized(
	order: { side: string; quantity: number },
	{ quantity: held, openBuy, openSell }: Awaited<ReturnType<Risk["position"]>>,
	price: number,
	manifest: ModelManifest,
	capital: number,
	bandPct: number
): number {
	const cap =
		capital *
		(manifest.riskLimits?.maxExposureFraction ?? DEFAULT_MAX_EXPOSURE_FRACTION);
	const room =
		order.side === "buy"
			? Math.max(0, cap / (price * worstPriceFactor(bandPct)) - held - openBuy)
			: held - openSell;
	return floor8(Math.min(order.quantity, room));
}

/** Smallest order notional, as a fraction of the allocated capital: below it the gap is rounding dust. */
const MIN_GAP_FRACTION = 0.0001;

/** Total deadline of one scraper read; the heavy routes' SQL `MAX_EXECUTION_TIME` is the same 10 s, so a retry never doubles a query. */
const SCRAPER_READ_TIMEOUT_MS = 10_000;

// The two rejecting statuses of `OrderStatus`: pre-trade checks, and the broker.
const REJECTIONS = new Set(["rejected", "broker_rejected"]);

function holdReason(gap: number, minQuantity: number): string {
	if (gap === 0) {
		return "";
	}
	// 1e-8: the order precision, the only floor of a close (float residue of the ledger).
	return Math.abs(gap) < Math.max(minQuantity, 1e-8)
		? "below-min-gap"
		: "no-room";
}

/**
 * One pass over the promoted models (ADR-0087). Per model: load it once (manifest
 * `admissible`, sha256 checks), audit its promotion (fail closed: no decision
 * before the event is on the bus), then decide on the last closed bar once. A
 * failure of one model never stops the others and never sends an intent.
 */
export function createDecisionTick(deps: {
	promoted: readonly PromotedModel[];
	trainer: Trainer;
	scraper: Scraper;
	risk: Risk;
	audit: Audit;
	/** Bars of the window the model decides on (features normalise from its first bar). */
	windowBars: number;
	/** FEATURE_TRAINED_DECISION_BARS: no intent on a bar the model does not decide on. */
	trainedBarsOnly?: boolean;
	/** Capital of risk-execution (`RISK_ALLOCATED_CAPITAL`): orders are sized on it, not on the manifest's simulated cash. */
	allocatedCapital: number;
	/** Per-order caps of risk-execution (same limits): a larger gap is split into several orders. */
	orderLimits: ReturnType<typeof orderLimitsFromEnv>;
	now?: () => number;
}) {
	const now = deps.now ?? Date.now;
	const loaded = new Map<string, Loaded>();
	/** Symbol -> promoted version refused at load: not read again until a new version is promoted. */
	const refused = new Map<string, string>();
	const audited = new Set<string>();
	const decided = new Map<string, number>();
	/** Symbol -> last skip logged, cleared by a decision. */
	const skipped = new Map<string, string>();

	/** Counts why a model did not decide; logs and answers true only when that changes. */
	function skip(model: PromotedModel, reason: string): boolean {
		DECISION_SKIPPED_TOTAL.inc({ reason });
		// No error message in the key: it carries the candle window URL, new at every bar.
		const state = `${model.version}:${reason}`;
		if (skipped.get(model.symbol) === state) {
			return false;
		}
		skipped.set(model.symbol, state);
		getLogger().warn("Promoted model skipped", { ...model, reason });
		return true;
	}

	async function load(model: PromotedModel): Promise<Loaded | undefined> {
		if (refused.get(model.symbol) === model.version) {
			return undefined;
		}
		const known = loaded.get(model.symbol);
		if (known) {
			return known;
		}
		const refuse = (reason: string): void => {
			refused.set(model.symbol, model.version);
			skip(model, reason);
		};
		const manifest = await deps.trainer.manifest(model.symbol, model.version);
		// Eligible only: a promotion of a non-admissible model decides nothing (ADR-0069, ADR-0049 §1.4).
		if (manifest.admission?.admissible !== true) {
			refuse("not-admissible");
			return undefined;
		}
		const intervalMs = manifest.replay?.intervalMs;
		if (intervalMs === undefined || !isSupportedInterval(intervalMs)) {
			refuse("unsupported-interval");
			return undefined;
		}
		// The decider feeds market inputs, the agent state and the event input, no signal inputs (a signal-trained model has more).
		const { network } = manifest.genome;
		const fields = new Set(manifest.features?.fields);
		const marketGroups = MARKET_GROUP_FIELDS.every((field) =>
			fields.has(field)
		);
		const extra = marketGroups ? MARKET_GROUP_FIELDS.length : 0;
		if (
			network.inputDim !==
			marketInputDim(manifest.genome.rl.horizon) + extra
		) {
			refuse("incompatible-features");
			return undefined;
		}
		const weights = await deps.trainer.weights(model.symbol, model.version);
		verifyModel({
			model,
			manifest,
			weights: weights.bytes,
		});
		const value = {
			manifest,
			// A copy: float32 needs 4-byte alignment, a Buffer slice may not have it.
			weights: new Float32Array(new Uint8Array(weights.bytes).buffer),
			intervalMs,
			marketGroups,
		};
		loaded.set(model.symbol, value);
		return value;
	}

	async function sendSlices(
		model: PromotedModel,
		bar: number,
		side: Intent["side"],
		quantity: number,
		price: number
	): Promise<void> {
		// Slices of at most the per-order caps, valued at the worst price risk-execution can check (no limit price is sent).
		const { orderNotionalPct, priceBandPct, maxQuantity } = deps.orderLimits;
		const slice = floor8(
			Math.min(
				(orderNotionalPct * deps.allocatedCapital) /
					(price * worstPriceFactor(priceBandPct)),
				maxQuantity[model.symbol] ?? Number.POSITIVE_INFINITY
			)
		);
		// A cap rounded down to 0 sends nothing: Intent.parse would refuse a zero quantity on every pass.
		let remaining = slice > 0 ? quantity : 0;
		let rank = 0;
		while (remaining > 0) {
			const part = Math.min(remaining, slice);
			const sent = await deps.risk.send({
				decisionId: decisionId(model.symbol, bar, rank++),
				symbol: model.symbol,
				side,
				quantity: part,
				referencePrice: price,
				// Decision time, not the bar close: a daily bar lands ~1 h 30 after its close (ADR-0087 §5).
				referenceAt: now(),
				// Equal slices would be duplicates for risk-execution.
				allowRepeat: rank > 1 ? true : undefined,
				model,
			});
			// A duplicate id means risk-execution already took the intent (an answer lost to our timeout):
			// success, unless it says that first order was rejected.
			let result = sent;
			if (sent.reason === "duplicate_client_order_id") {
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
				break;
			}
			remaining = floor8(remaining - part);
		}
	}

	async function decide(model: PromotedModel, current: Loaded): Promise<void> {
		const { manifest, intervalMs } = current;
		const bar = Math.floor(now() / intervalMs) * intervalMs - intervalMs;
		if ((decided.get(model.symbol) ?? 0) >= bar) {
			return;
		}
		const read = (from: number) =>
			deps.scraper.candles(
				model.symbol,
				from,
				bar + intervalMs,
				intervalMs,
				AbortSignal.timeout(SCRAPER_READ_TIMEOUT_MS)
			);
		// The bar alone first: while it is not in, a pass does not read the whole window.
		if ((await read(bar)).length === 0) {
			skip(model, "missing-bar");
			return;
		}
		// The market groups need their fixed history whatever the window (one-minute models only have them).
		const bars =
			current.marketGroups && intervalMs === 60_000
				? Math.max(deps.windowBars, MARKET_LOOKBACK_BARS)
				: deps.windowBars;
		const from = bar - bars * intervalMs;
		const candles = await read(from);
		const records = current.marketGroups
			? await deps.scraper.marketRecords(
					model.symbol,
					from,
					bar + intervalMs,
					AbortSignal.timeout(SCRAPER_READ_TIMEOUT_MS)
				)
			: undefined;
		const replay = manifest.replay;
		const decision =
			replay &&
			decideOnLastBar({
				genome: manifest.genome,
				weights: current.weights,
				simulator: {
					...replay.simulator,
					initialCash: deps.allocatedCapital,
					maxExposureFraction: manifest.riskLimits?.maxExposureFraction,
				},
				candles,
				records,
			});
		// A gap left too few bars, or the bar is not usable: try again on the next pass.
		if (!decision || decision.barTimestamp !== bar) {
			skip(model, "missing-bar");
			return;
		}
		if (deps.trainedBarsOnly && !decision.decisionBar) {
			decided.set(model.symbol, bar);
			skipped.delete(model.symbol);
			return;
		}
		// Target position (ADR-0087 §3): the order is the gap to the real position, open orders counted
		// as filled; a sale never exceeds
		// what is not already on sale, a buy fits in what is left of the exposure cap.
		// A failed read throws: no intent, retried next pass.
		const held = await deps.risk.position(model.symbol);
		const gap =
			decision.position - (held.quantity + held.openBuy - held.openSell);
		const side = gap > 0 ? "buy" : "sell";
		const quantity = sized(
			{ side, quantity: Math.abs(gap) },
			held,
			decision.price,
			manifest,
			deps.allocatedCapital,
			deps.orderLimits.priceBandPct
		);
		// A target of zero closes the position whatever its size.
		const minQuantity =
			decision.position === 0
				? 0
				: (deps.allocatedCapital * MIN_GAP_FRACTION) / decision.price;
		if (quantity > 0 && quantity >= minQuantity) {
			DECISION_BAR_TO_SEND_SECONDS.observe((now() - bar - intervalMs) / 1000);
			await sendSlices(model, bar, side, quantity, decision.price);
		} else {
			DECISION_INTENTS_TOTAL.inc({
				outcome: "hold",
				reason: holdReason(gap, minQuantity),
			});
		}
		decided.set(model.symbol, bar);
		skipped.delete(model.symbol);
	}

	return async (): Promise<void> => {
		const end = DECISION_PASS_DURATION_SECONDS.startTimer();
		for (const model of deps.promoted) {
			try {
				const current = await load(model);
				if (!current) {
					continue;
				}
				if (!audited.has(model.symbol)) {
					await deps.audit.promotionLoaded({
						...model,
						sha256: current.manifest.weights.sha256,
					});
					audited.add(model.symbol);
				}
				await decide(model, current);
			} catch (error) {
				if (skip(model, "error")) {
					getLogger().error("Decision failed", {
						...model,
						error: normalizeError(error),
					});
				}
			}
		}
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
