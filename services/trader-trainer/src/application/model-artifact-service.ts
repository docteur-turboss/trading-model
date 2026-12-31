import { normalizeError } from "@trading-model/contracts/errors";
import { getLogger } from "@trading-model/contracts/logger-registry";
import { AGENT_STATE_DIM } from "@trading-model/model-runtime/agent/agent-state";
import { isEventDriven } from "@trading-model/model-runtime/agent/decision-events";
import { holdReferencePnl } from "@trading-model/model-runtime/env/multi-asset-wallet";
import { Cash, Percentage, Price } from "@trading-model/primitives/primitives";
import { DAY_MS } from "@trading-model/primitives/time";
import {
	MODEL_ADMISSION_FAILED_TOTAL,
	MODEL_ADMISSION_TOTAL,
	MODEL_ARTIFACTS_TOTAL,
	MODEL_CALMAR,
	MODEL_HOLD_GAP,
	MODEL_SORTINO,
	MODEL_TRADES,
} from "../config/metrics";
import {
	eventInputLayout,
	networkInputLayout,
} from "../domain/agent/agent-state";
import type { WindowSet } from "../domain/genetic-algorithm/generation-types";
import type {
	GenomeFitnessMeta,
	MarketStep,
} from "../domain/genetic-algorithm/genome";
import { SIMULATOR_PARAMS } from "../domain/genetic-algorithm/rl-backend";
import { summaryFromManifest } from "../domain/genome-summary-builder";
import type { MarketDataBuffer } from "../domain/market-data-buffer";
import type { TradingSymbol } from "../domain/market-data-types";
import {
	assessAdmission,
	failedCriteria,
	type ModelAdmission,
} from "../domain/model-admission";
import type {
	ModelComponent,
	ModelReplayWindow,
} from "../domain/model-artifact";
import type { ModelArtifactStorePort } from "../domain/ports/model-artifact-store.port";
import type { StoredModelRef } from "../domain/ports/model-publisher.port";
import {
	ArtifactTrainingInfo,
	type BestAgentSummary,
} from "../domain/training-state";
import type { TrainingSuccess } from "../domain/training-types";
import type { TrainerDeps } from "./trainer";

/** Normalization of a stored model: drift baseline. */
export interface LastModel {
	createdAt: number;
	normalization: Record<string, unknown>;
}

/** What the trainer applies to its own state after a rehydration. */
export interface RehydratedModel {
	symbol: TradingSymbol;
	snapshot: ArtifactTrainingInfo;
	lastModel: LastModel;
	ref: StoredModelRef;
}

/**
 * Exports what the verdict measured on the test segment: ratios, trades, gap
 * to the ADR-0097 buy and hold PnL on the same bars, and each failed criterion
 * of a rejected model. A value the run did not measure is not set.
 */
export function reportAdmission(
	symbol: string,
	meta: GenomeFitnessMeta | undefined,
	market: readonly MarketStep[],
	admission: ModelAdmission
): void {
	const curve = meta?.pnlCurve;
	if (!curve) {
		return;
	}
	const labels = { symbol, segment: admission.evaluatedOn };
	MODEL_SORTINO.set(labels, admission.criteria.sortino);
	MODEL_CALMAR.set(labels, admission.criteria.calmar);
	if (meta.trades !== undefined) {
		MODEL_TRADES.set(labels, meta.trades);
	}
	const closes = (meta.benchmark ?? market).map((bar) => Number(bar.price));
	const hold = holdReferencePnl(
		{
			initialCash: Cash.of(SIMULATOR_PARAMS.initialCash),
			initialPrice: Price.of(closes[0]),
			feeRate: Percentage.of(SIMULATOR_PARAMS.feeRate),
			executionCostRate: Percentage.of(SIMULATOR_PARAMS.executionCostRate),
		},
		{ [symbol]: closes }
	);
	MODEL_HOLD_GAP.set(
		labels,
		curve.total() - hold.reduce((sum, change) => sum + change, 0)
	);
	if (!admission.admissible) {
		const failed = failedCriteria(
			admission.criteria,
			curve.maxDrawdown() / SIMULATOR_PARAMS.initialCash,
			admission.thresholds.minSharpe
		);
		for (const criterion of meta.trades ? failed : [...failed, "trades"]) {
			MODEL_ADMISSION_FAILED_TOTAL.inc({ criterion });
		}
	}
}

/**
 * Rank of the next admission verdict of a symbol (ADR-0069): above the
 * newest recorded rank and the versions still held, so retention pruning
 * never lowers it. `undefined` on a read failure: the model is then not
 * stored, so no asset manifest lacks its rank.
 */
export async function nextAttempt(
	models: ModelArtifactStorePort,
	symbol: string
): Promise<number | undefined> {
	try {
		const [latest, held] = await Promise.all([
			models.latest(symbol),
			models.count(symbol),
		]);
		const recorded = latest?.attempt ?? latest?.admission?.attempt ?? 0;
		return Math.max(recorded, held) + 1;
	} catch (err) {
		getLogger().warn("Admission attempt rank unavailable, model not stored", {
			context: { symbol, err: normalizeError(err).message },
		});
	}
}

/** Reads and writes the versioned model artifacts (ADR-0022); owns no trainer state. */
export class ModelArtifactService {
	constructor(
		private readonly _dataBuffer: MarketDataBuffer,
		private readonly _deps: Pick<
			TrainerDeps,
			"models" | "instanceId" | "dailyCosts"
		>
	) {}

	/**
	 * Newest stored agent of each symbol. An unreadable manifest is logged and
	 * skipped (startup goes on).
	 */
	async rehydrate(
		symbols: readonly TradingSymbol[]
	): Promise<RehydratedModel[]> {
		const models = this._deps.models;
		const found: RehydratedModel[] = [];
		const layouts = [false, true].map((events) =>
			JSON.stringify(this._layout(events))
		);
		for (const symbol of symbols) {
			try {
				const manifest = await models.latest(String(symbol));
				if (!manifest) {
					continue;
				}
				if (!layouts.includes(JSON.stringify(manifest.features))) {
					// Published before the 18-input layout: retrained, not served.
					getLogger().warn("Stored model has another feature layout, skipped", {
						context: { symbol, version: manifest.version },
					});
					continue;
				}
				found.push({
					symbol,
					snapshot: new ArtifactTrainingInfo(
						String(symbol),
						summaryFromManifest(manifest)
					),
					lastModel: {
						createdAt: Date.parse(manifest.createdAt),
						normalization: manifest.normalization,
					},
					ref: {
						version: manifest.version,
						sha256: manifest.weights.sha256,
						admissible: manifest.admission?.admissible ?? false,
						minSharpe: manifest.admission?.thresholds.minSharpe,
					},
				});
				getLogger().info("Best agent rehydrated", {
					context: { symbol, version: manifest.version },
				});
			} catch (err) {
				getLogger().error("Cannot rehydrate the best agent from its manifest", {
					context: { symbol, err: normalizeError(err).message },
				});
			}
		}
		return found;
	}

	/**
	 * Writes the best agent as a versioned artifact. A failed write is logged
	 * and counted: the training itself succeeded, its result stays usable.
	 * Returns `undefined` when nothing was stored (nothing may then be published).
	 */
	async store(
		result: TrainingSuccess,
		windowSets: WindowSet[],
		summary: BestAgentSummary | null,
		components?: ModelComponent[],
		/** Stored as `analyst.<symbol>` or `sector.<assetType>.<sector>` (ADR-0076 §7): no admission verdict except the allocator's (ADR-0069), market inputs only; the window stays `result.symbol`'s. */
		as?: { role: NonNullable<StoredModelRef["role"]>; symbol: string }
	): Promise<{ ref: StoredModelRef; lastModel: LastModel } | undefined> {
		const models = this._deps.models;
		const weights = result.bestGenome.trainedWeights;
		if (!(summary && weights)) {
			MODEL_ARTIFACTS_TOTAL.inc({ result: "skipped" });
			getLogger().warn(
				"Model not stored: the best genome has no trained weights",
				{
					context: { symbol: result.symbol },
				}
			);
			return;
		}
		const normalization = this._dataBuffer.snapshotNormalization(result.symbol);
		const last = windowSets[windowSets.length - 1];
		const { role, symbol = result.symbol } = as ?? {};
		try {
			const judged = !role || role === "allocator";
			const attempt = judged ? await nextAttempt(models, symbol) : undefined;
			if (judged && attempt === undefined) {
				MODEL_ARTIFACTS_TOTAL.inc({ result: "skipped" });
				return;
			}
			const admission = judged
				? assessAdmission(result.bestFitnessMeta, last?.test ?? [], attempt)
				: undefined;
			const layout = this._layout(isEventDriven(result.bestGenome.rl.horizon));
			const source =
				this._dataBuffer.signalKeys.length > 0
					? this._dataBuffer.signalSource(result.symbol)
					: undefined;
			const stored = await models.save({
				symbol,
				instanceId: this._deps.instanceId,
				bestGenome: result.bestGenome,
				weights: new Float32Array(weights),
				features: {
					...(role
						? {
								dim: layout.dim - AGENT_STATE_DIM,
								fields: layout.fields.slice(0, -AGENT_STATE_DIM),
							}
						: layout),
					...(source && { signals: source }),
				},
				normalization,
				summary,
				admission,
				attempt,
				window: this._replayWindow(result.symbol, last),
				components,
				role,
				allocation: result.allocation,
			});
			MODEL_ARTIFACTS_TOTAL.inc({ result: "stored" });
			const admissible = admission?.admissible ?? false;
			if (judged) {
				MODEL_ADMISSION_TOTAL.inc({
					result: admissible ? "admissible" : "rejected",
				});
			}
			getLogger().info("Model stored", {
				context: { symbol, version: stored.version, admissible },
			});
			return {
				ref: {
					version: stored.version,
					sha256: stored.sha256,
					admissible,
					minSharpe: admission?.thresholds.minSharpe,
					role,
				},
				lastModel: { createdAt: Date.parse(stored.createdAt), normalization },
			};
		} catch (err) {
			MODEL_ARTIFACTS_TOTAL.inc({ result: "error" });
			getLogger().error("Failed to store model artifact", {
				context: {
					symbol: result.symbol,
					err: normalizeError(err).message,
				},
			});
		}
	}

	private _layout(events: boolean) {
		const layout = events ? eventInputLayout : networkInputLayout;
		return layout(this._dataBuffer.signalKeys, this._dataBuffer.marketGroups);
	}

	/** Candle window of the session, for the manifest `replay` block (ADR-0079). */
	private _replayWindow(
		symbol: TradingSymbol,
		last: WindowSet | undefined
	): ModelReplayWindow | undefined {
		const testFrom = last?.test?.[0]?.timestamp;
		if (!last?.replay || testFrom === undefined) {
			return;
		}
		const costs = this._deps.dailyCosts(symbol);
		return {
			...last.replay,
			testFrom,
			...(costs && {
				intervalMs: DAY_MS,
				simulator: { ...SIMULATOR_PARAMS, ...costs },
			}),
		};
	}
}
