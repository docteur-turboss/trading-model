import { normalizeError } from "@trading-model/contracts/errors";
import { getLogger } from "@trading-model/contracts/logger-registry";
import { AGENT_STATE_DIM } from "@trading-model/model-runtime/agent/agent-state";
import { isEventDriven } from "@trading-model/model-runtime/agent/decision-events";
import {
	MODEL_ADMISSION_TOTAL,
	MODEL_ARTIFACTS_TOTAL,
} from "../config/metrics";
import {
	eventInputLayout,
	networkInputLayout,
} from "../domain/agent/agent-state";
import type { WindowSet } from "../domain/genetic-algorithm/generation-types";
import { SIMULATOR_PARAMS } from "../domain/genetic-algorithm/rl-backend";
import { summaryFromManifest } from "../domain/genome-summary-builder";
import type { MarketDataBuffer } from "../domain/market-data-buffer";
import { DAY_MS, type TradingSymbol } from "../domain/market-data-types";
import { assessAdmission } from "../domain/model-admission";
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
		const [latest, versions] = await Promise.all([
			models.latest(symbol),
			models.list(symbol),
		]);
		const recorded = latest?.attempt ?? latest?.admission?.attempt ?? 0;
		return Math.max(recorded, versions.length) + 1;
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
		const layouts = [
			JSON.stringify(
				networkInputLayout(
					this._dataBuffer.signalKeys,
					this._dataBuffer.marketGroups
				)
			),
			JSON.stringify(
				eventInputLayout(
					this._dataBuffer.signalKeys,
					this._dataBuffer.marketGroups
				)
			),
		];
		for (const symbol of symbols) {
			try {
				const manifest = await models.latest(String(symbol));
				if (!manifest) {
					continue;
				}
				if (!layouts.includes(JSON.stringify(manifest.features))) {
					// Published before the 18-input layout (ADR-0078): retrained, not served.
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
		/** Stored as `analyst.<symbol>` or `sector.<assetType>.<sector>` (ADR-0076 §7): no admission verdict, market inputs only; the window stays `result.symbol`'s. */
		as?: { role: "analyst" | "sector" | "allocator"; symbol: string }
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
			const attempt = role ? undefined : await nextAttempt(models, symbol);
			if (!role && attempt === undefined) {
				MODEL_ARTIFACTS_TOTAL.inc({ result: "skipped" });
				return;
			}
			const admission = role
				? undefined
				: assessAdmission(result.bestFitnessMeta, last?.test ?? [], attempt);
			const layout = isEventDriven(result.bestGenome.rl.horizon)
				? eventInputLayout(
						this._dataBuffer.signalKeys,
						this._dataBuffer.marketGroups
					)
				: networkInputLayout(
						this._dataBuffer.signalKeys,
						this._dataBuffer.marketGroups
					);
			const stored = await models.save({
				symbol,
				instanceId: this._deps.instanceId,
				bestGenome: result.bestGenome,
				weights: new Float32Array(weights),
				features: role
					? {
							dim: layout.dim - AGENT_STATE_DIM,
							fields: layout.fields.slice(0, -AGENT_STATE_DIM),
						}
					: layout,
				normalization,
				summary,
				admission,
				attempt,
				window: this._replayWindow(result.symbol, last),
				components,
				role,
			});
			MODEL_ARTIFACTS_TOTAL.inc({ result: "stored" });
			const admissible = admission?.admissible ?? false;
			if (!role) {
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
