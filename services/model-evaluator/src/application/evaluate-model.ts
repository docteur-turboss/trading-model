import { expectedInputDim } from "@trading-model/model-runtime/agent/decision-events";
import {
	manifestSignals,
	type SignalSeries,
} from "@trading-model/model-runtime/features/signal-features";
import type { ScraperClient } from "@trading-model/model-runtime/model-api/scraper-client";
import type { ModelArtifactReader } from "@trading-model/model-runtime/model-artifact-reader";
import {
	isSupportedInterval,
	type ModelManifest,
	verifyModel,
} from "@trading-model/model-runtime/model-manifest";
import { withEncoderComponents } from "@trading-model/model-runtime/neural-network/encoder-layout";
import type { SignalHistoryPort } from "@trading-model/model-runtime/signals/scraper-signal-history";
import {
	MODEL_EVALUATIONS_TOTAL,
	MODEL_REPLAY_SHARPE_GAP,
} from "../config/metrics";
import {
	compositionOutcome,
	type EvaluationRecord,
	type PublishedModel,
	type ReplayOutcome,
	replayOutcome,
	type SectorInput,
	toFloats,
	toRecord,
} from "../domain/model-evaluation";

type Trainer = Pick<ModelArtifactReader<ModelManifest>, "manifest" | "weights">;
type Scraper = Pick<ScraperClient, "candles" | "marketRecords">;

/** Whole evaluation, under the bus handler deadline (85 s) so it stops before its redelivery starts. */
const EVALUATION_BUDGET_MS = 75_000;

async function loadVerified(
	trainer: Trainer,
	model: Parameters<typeof verifyModel>[0]["model"]
) {
	const [manifest, { bytes }] = await Promise.all([
		trainer.manifest(model.symbol, model.version),
		trainer.weights(model.symbol, model.version),
	]);
	verifyModel({ model, manifest, weights: bytes });
	return { manifest, weights: bytes };
}

interface Deps {
	trainer: Trainer;
	scraper: Scraper;
	signals: Pick<SignalHistoryPort, "loadWindow">;
	now?: () => Date;
}

type Model = Awaited<ReturnType<typeof loadVerified>>;
type Window = NonNullable<ModelManifest["replay"]>;

/**
 * The signals a model with signal inputs read, as the trainer did: its asset
 * route, from its window start to `to` (ADR-0081 §5); a string: why it cannot
 * be replayed. A read error propagates: the bus retries the delivery.
 */
async function loadSignals(
	deps: Deps,
	manifest: ModelManifest,
	window: Window
): Promise<SignalSeries | string | undefined> {
	const inputs = manifestSignals(manifest);
	return typeof inputs === "object"
		? {
				...inputs,
				signals: await deps.signals.loadWindow(
					inputs.assetId,
					inputs.from,
					window.to
				),
			}
		: inputs;
}

/** Reads a sector's analysts (manifests, weights, candles, signals, market records) for the window (ADR-0076 §3); a string: why one cannot be replayed. */
async function loadSector(
	deps: Deps,
	{ manifest, weights }: Model,
	window: Window,
	signal: AbortSignal
): Promise<SectorInput | string | undefined> {
	const components = (manifest.components ?? []).flatMap(
		({ symbol, version, role }) =>
			symbol && role !== "encoder" ? [{ symbol, version }] : []
	);
	if (components.length === 0) {
		return undefined;
	}
	const assets = await Promise.all(
		components.map(async ({ symbol, version }) => {
			const [analyst, candles] = await Promise.all([
				loadVerified(deps.trainer, { symbol, version }),
				deps.scraper.candles(
					symbol.replace(/^analyst\./, ""),
					window.from,
					window.to,
					window.intervalMs,
					signal
				),
			]);
			const { genome, features } = analyst.manifest;
			const signals = await loadSignals(deps, analyst.manifest, window);
			if (typeof signals === "string") {
				return signals;
			}
			const records = expectedInputDim(genome.rl.horizon, features?.fields)
				.marketGroups
				? await deps.scraper.marketRecords(
						symbol.replace(/^analyst\./, ""),
						window.from,
						window.to,
						signal
					)
				: undefined;
			return {
				symbol,
				analyst: {
					genome,
					weights: await withEncoderComponents(
						deps.trainer,
						analyst.manifest,
						toFloats(analyst.weights)
					),
				},
				candles,
				signals,
				records,
			};
		})
	);
	const refused = assets.find((asset) => typeof asset === "string");
	if (refused) {
		return refused;
	}
	return {
		manager: {
			genome: manifest.genome,
			weights: await withEncoderComponents(
				deps.trainer,
				manifest,
				toFloats(weights)
			),
		},
		pooling: manifest.pooling ?? "mean+max",
		assets: assets.filter((asset) => typeof asset === "object"),
	};
}

/**
 * Reads the window of the manifest, never later than `to`, and replays the
 * model on it. A sector, or an allocator over its sectors: lower levels are
 * read first (ADR-0076 §7).
 */
async function replay(
	deps: Deps,
	model: Model,
	signal: AbortSignal
): Promise<ReplayOutcome> {
	const { manifest, weights } = model;
	const window = manifest.replay;
	if (!window) {
		return { replay: "failed", reason: "no-window" };
	}
	if (manifest.role === "analyst") {
		// Allocates nothing: replayed only inside a sector (ADR-0076 §7).
		return { replay: "failed", reason: "analyst-alone" };
	}
	if (manifest.role === "encoder") {
		// Has no symbol to read: replayed only inside the asset model naming it (ADR-0076 §7).
		return { replay: "failed", reason: "encoder-alone" };
	}
	if (!isSupportedInterval(window.intervalMs)) {
		return {
			replay: "failed",
			reason: `unsupported-interval: ${window.intervalMs} ms`,
		};
	}
	if (manifest.role === "sector" || manifest.role === "allocator") {
		const sectors = await Promise.all(
			manifest.role === "allocator"
				? (manifest.components ?? []).map(async ({ symbol, version }) =>
						symbol
							? loadSector(
									deps,
									await loadVerified(deps.trainer, { symbol, version }),
									window,
									signal
								)
							: undefined
					)
				: [loadSector(deps, model, window, signal)]
		);
		const refused = sectors.find((sector) => typeof sector === "string");
		if (refused) {
			return { replay: "failed", reason: refused };
		}
		const loaded = sectors.filter((sector) => typeof sector === "object");
		if (loaded.length === 0 || loaded.length !== sectors.length) {
			return { replay: "failed", reason: "no-components" };
		}
		signal.throwIfAborted();
		return compositionOutcome(window, manifest, weights, loaded, signal);
	}
	const { genome, features } = manifest;
	// A read error propagates: the delivery fails and the bus retries it (ADR-0073).
	const [candles, signals] = await Promise.all([
		deps.scraper.candles(
			manifest.symbol,
			window.from,
			window.to,
			window.intervalMs,
			signal
		),
		loadSignals(deps, manifest, window),
	]);
	if (typeof signals === "string") {
		return { replay: "failed", reason: signals };
	}
	const records = expectedInputDim(genome.rl.horizon, features?.fields)
		.marketGroups
		? await deps.scraper.marketRecords(
				manifest.symbol,
				window.from,
				window.to,
				signal
			)
		: undefined;
	// A late answer must not be replayed once the delivery was abandoned.
	signal.throwIfAborted();
	const merged = await withEncoderComponents(
		deps.trainer,
		manifest,
		toFloats(weights)
	);
	return replayOutcome(
		window,
		manifest,
		new Uint8Array(merged.buffer),
		candles,
		records,
		signals,
		signal
	);
}

/**
 * Handles one `training.model.published` delivery; the bus skips a
 * `messageId` already handled (ADR-0073). Weights that fail the checks fail
 * the delivery, which goes through the bus retries.
 */
export function createEvaluateModel(deps: Deps) {
	const now = deps.now ?? (() => new Date());
	return async (
		event: PublishedModel,
		busSignal?: AbortSignal
	): Promise<EvaluationRecord> => {
		const signal = AbortSignal.any([
			AbortSignal.timeout(EVALUATION_BUDGET_MS),
			...(busSignal ? [busSignal] : []),
		]);
		const model = await loadVerified(deps.trainer, event);
		const { manifest } = model;
		const outcome = await replay(deps, model, signal);
		const published = manifest.admission?.criteria?.sharpe;
		if (outcome.replay === "done" && published !== undefined) {
			MODEL_REPLAY_SHARPE_GAP.set(
				{ symbol: manifest.symbol },
				outcome.metrics.sharpe - published
			);
		}
		signal.throwIfAborted();
		MODEL_EVALUATIONS_TOTAL.inc({
			outcome:
				outcome.replay === "done" ? "done" : outcome.reason.split(":")[0],
		});
		return toRecord(manifest, now(), outcome);
	};
}
