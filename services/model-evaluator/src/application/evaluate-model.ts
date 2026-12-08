import type { ScraperClient } from "@trading-model/model-runtime/model-api/scraper-client";
import {
	isSupportedInterval,
	type ModelManifest,
	verifyModel,
} from "@trading-model/model-runtime/model-manifest";
import { MODEL_REPLAY_SHARPE_GAP } from "../config/metrics";
import {
	compositionOutcome,
	type EvaluationRecord,
	type PublishedModel,
	type ReplayOutcome,
	replayOutcome,
	type SectorInput,
	toRecord,
} from "../domain/model-evaluation";

interface Store {
	has(symbol: string, version: string): Promise<boolean>;
	create(record: EvaluationRecord): Promise<boolean>;
}

interface Trainer {
	manifest(symbol: string, version: string): Promise<ModelManifest>;
	weights(symbol: string, version: string): Promise<{ bytes: Uint8Array }>;
}

type Scraper = Pick<ScraperClient, "candles">;

/** Whole evaluation, under the bus handler deadline (85 s) so it stops before its redelivery starts. */
const EVALUATION_BUDGET_MS = 75_000;

/** A manifest and its weights, once they passed the checks. */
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
}

type Model = Awaited<ReturnType<typeof loadVerified>>;
type Window = NonNullable<ModelManifest["replay"]>;

/** Reads a sector's analysts (manifests, weights, candles) for the window (ADR-0076 §3). */
async function loadSector(
	deps: Deps,
	{ manifest, weights }: Model,
	window: Window,
	signal: AbortSignal
): Promise<SectorInput | undefined> {
	const components = (manifest.components ?? []).flatMap(
		({ symbol, version }) => (symbol ? [{ symbol, version }] : [])
	);
	if (components.length === 0) {
		return undefined;
	}
	const analysts = await Promise.all(
		components.map(async ({ symbol, version }) => {
			const [analyst, candles] = await Promise.all([
				loadVerified(deps.trainer, { symbol, version }),
				deps.scraper.candles(
					symbol,
					window.from,
					window.to,
					window.intervalMs,
					signal
				),
			]);
			return {
				symbol,
				genome: analyst.manifest.genome,
				weights: analyst.weights,
				candles,
			};
		})
	);
	return {
		manager: { genome: manifest.genome, weights },
		pooling: manifest.pooling,
		analysts,
	};
}

/** Replays a sector, or an allocator over its sectors: lower levels are read first (ADR-0076 §7). */
async function replayComposition(
	deps: Deps,
	model: Model,
	window: Window,
	signal: AbortSignal
): Promise<ReplayOutcome> {
	const { manifest, weights } = model;
	const sectors =
		manifest.role === "allocator"
			? await Promise.all(
					(manifest.components ?? []).map(async ({ symbol, version }) => {
						if (!symbol) {
							return;
						}
						const sector = await loadVerified(deps.trainer, {
							symbol,
							version,
						});
						return loadSector(deps, sector, window, signal);
					})
				)
			: [await loadSector(deps, model, window, signal)];
	const loaded = sectors.filter((sector) => sector !== undefined);
	if (loaded.length === 0 || loaded.length !== sectors.length) {
		return { replay: "failed", reason: "no-components" };
	}
	signal.throwIfAborted();
	return compositionOutcome(window, manifest, weights, loaded);
}

/** Reads the window of the manifest, never later than `to`, and replays the model on it. */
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
	const intervalMs = window.intervalMs;
	if (!isSupportedInterval(intervalMs)) {
		return {
			replay: "failed",
			reason: `unsupported-interval: ${intervalMs} ms`,
		};
	}
	if (manifest.role === "sector" || manifest.role === "allocator") {
		return replayComposition(deps, model, window, signal);
	}
	// A read error propagates: the delivery fails and the bus retries it (ADR-0073).
	const candles = await deps.scraper.candles(
		manifest.symbol,
		window.from,
		window.to,
		intervalMs,
		signal
	);
	// A late answer must not be replayed once the delivery was abandoned.
	signal.throwIfAborted();
	return replayOutcome(
		window,
		manifest.genome,
		weights,
		candles,
		manifest.riskLimits?.maxExposureFraction
	);
}

/**
 * Handles one `training.model.published` delivery (at-least-once): idempotent
 * on `(symbol, version)`, nothing is recorded for weights that fail the
 * checks (the delivery fails and goes through the bus retries, ADR-0073).
 */
export function createEvaluateModel(deps: {
	store: Store;
	trainer: Trainer;
	scraper: Scraper;
	now?: () => Date;
}) {
	const now = deps.now ?? (() => new Date());
	return async (
		event: PublishedModel,
		busSignal?: AbortSignal
	): Promise<"recorded" | "duplicate"> => {
		const signal = AbortSignal.any([
			AbortSignal.timeout(EVALUATION_BUDGET_MS),
			...(busSignal ? [busSignal] : []),
		]);
		if (await deps.store.has(event.symbol, event.version)) {
			return "duplicate";
		}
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
		return (await deps.store.create(toRecord(manifest, now(), outcome)))
			? "recorded"
			: "duplicate";
	};
}
