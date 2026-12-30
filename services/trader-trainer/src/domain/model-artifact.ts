import { actionLabels } from "@trading-model/model-runtime/agent/action-mapper";
import { DEFAULT_MAX_EXPOSURE_FRACTION } from "@trading-model/model-runtime/env/wallet-config";
import { WEIGHTS_FILE } from "@trading-model/model-runtime/model-artifact-reader";
import type { ModelManifestData } from "@trading-model/model-runtime/model-manifest";
import {
	ALLOCATOR_LEVERAGE_LIMITS,
	ALLOCATOR_RISK_LIMITS,
	type AllocationTrace,
} from "./genetic-algorithm/allocator";
import { EVAL_EPSILON } from "./genetic-algorithm/evaluation-phase";
import type { LamarckGenome } from "./genetic-algorithm/genome-fitness";
import { SIMULATOR_PARAMS } from "./genetic-algorithm/rl-backend";
import type { DeepReadonly } from "./genetic-algorithm/shared-types";
import type { ModelAdmission } from "./model-admission";
import type { BestAgentSummary } from "./training-state";

/**
 * A trained agent kept as an immutable, versioned artifact (ADR-0022): the
 * manifest holds everything needed to rebuild and run the agent, the weights
 * file holds its trained weights.
 */
const MODEL_FORMAT_VERSION = 1;
/** The trainer reads one-minute candles from the scraper. */
const CANDLE_INTERVAL_MS = 60_000;

/**
 * How the metrics were computed (ADR-0025). 2: wallet PnL, annualised Sharpe of
 * the bar curve, evaluation at a fixed epsilon. Absent on older manifests,
 * whose metrics came from the shaped reward: never compare the two. 4: fills
 * at the next bar's open with half-spread + slippage (ADR-0066): not comparable
 * with 3. 5: the simulator caps the position value at
 * `riskLimits.maxExposureFraction`.
 * 6: sharpe, avgPnl and maxDrawdown measured on the test segment
 * (`evaluatedOn`), not on the data the selection used (ADR-0068).
 * 7: a buy is reduced to the cap at the fill price instead of refused.
 */
const MODEL_METRICS_VERSION = 7;

type Replay = NonNullable<ModelManifestData["replay"]>;

/** Candle window a model was trained on, epoch ms. */
export type ModelReplayWindow = Pick<Replay, "from" | "testFrom" | "to"> &
	/** Bar length when it is not one minute, and the costs of a daily asset (ADR-0083). */
	Partial<Pick<Replay, "intervalMs" | "simulator">>;

/** A shared part of a model (ADR-0076 §7), immutable once published: content-addressed, `version` is the prefix of `sha256`. */
export interface ModelComponent {
	role: "trunk" | "analyst" | "sector" | "encoder";
	/** `analyst`: the stored model the component is, read by the sector replay. */
	symbol?: string;
	id: string;
	version: string;
	sha256: string;
}

/**
 * The manifest this trainer writes: the shared contract, narrowed to what it
 * produces, plus `actions` and `attempt`, which no reader parses.
 */
export type ModelManifest = Omit<
	ModelManifestData,
	"admission" | "components" | "role" | "pooling"
> & {
	/** ADR-0030 verdict on the test segment (ADR-0069); absent: not admissible. */
	admission?: ModelAdmission;
	/** Shared parts the weights contain (FEATURE_SHARED_TRUNK); absent: self-contained. */
	components?: ModelComponent[];
	role?: "analyst" | "sector" | "allocator" | "encoder";
	pooling?: "mean";
	/** Ordered actions: network output `i` is `actions[i]`; absent: sell, hold, buy (ADR-0076). */
	actions?: string[];
	/** Admission attempt rank of the symbol (ADR-0069), verdict or not; absent on older manifests and non-asset roles. */
	attempt?: number;
};

/** What lists and API responses tell about a version, without the manifest body. */
export type ModelSummary = Pick<
	ModelManifest,
	"symbol" | "version" | "createdAt" | "metrics"
> & { sha256: string };

/** A trained agent to store; the store adds the hash and the version. */
export interface NewModelArtifact {
	symbol: string;
	instanceId: string;
	bestGenome: DeepReadonly<LamarckGenome>;
	weights: Float32Array;
	features: ModelManifest["features"];
	normalization: ModelManifest["normalization"];
	summary: BestAgentSummary;
	admission?: ModelAdmission;
	attempt?: number;
	window?: ModelReplayWindow;
	components?: ModelComponent[];
	role?: ModelManifest["role"];
	allocation?: AllocationTrace;
}

export function modelVersion(createdAt: Date, sha256: string): string {
	const stamp = createdAt
		.toISOString()
		.replace(/\.\d{3}Z$/, "Z")
		.replace(/[-:]/g, "");
	return `${stamp}-${sha256.slice(0, 12)}`;
}

export function buildModelManifest(
	artifact: NewModelArtifact,
	stored: { version: string; createdAt: Date; sha256: string }
): ModelManifest {
	const {
		trainedWeights: _weights,
		heads: _heads,
		...genome
	} = artifact.bestGenome;
	const { summary } = artifact;
	return {
		formatVersion: MODEL_FORMAT_VERSION,
		symbol: artifact.symbol,
		version: stored.version,
		createdAt: stored.createdAt.toISOString(),
		producedBy: { instanceId: artifact.instanceId },
		weights: {
			file: WEIGHTS_FILE,
			dtype: "float32-le",
			length: artifact.weights.length,
			sha256: stored.sha256,
		},
		genome: JSON.parse(JSON.stringify(genome)),
		features: artifact.features,
		normalization: artifact.normalization,
		riskLimits: {
			maxExposureFraction: DEFAULT_MAX_EXPOSURE_FRACTION,
			...(artifact.role === "allocator" && ALLOCATOR_RISK_LIMITS),
			// Trained with leverage: two outputs more than one per sector plus cash.
			...(artifact.role === "allocator" &&
				artifact.bestGenome.network.outputDim ===
					(artifact.components?.length ?? 0) + 3 &&
				ALLOCATOR_LEVERAGE_LIMITS),
		},
		metrics: {
			metricsVersion: MODEL_METRICS_VERSION,
			generation: summary.generation,
			fitness: summary.fitness,
			sharpe: summary.sharpe,
			avgPnl: summary.avgPnl,
			maxDrawdown: summary.maxDrawdown,
			evaluatedOn: summary.evaluatedOn,
		},
		...(artifact.bestGenome.network.actionSet && {
			actions: actionLabels(artifact.bestGenome.network.actionSet),
		}),
		...(artifact.admission && { admission: artifact.admission }),
		...(artifact.attempt !== undefined && { attempt: artifact.attempt }),
		...(artifact.components && { components: artifact.components }),
		...(artifact.role && { role: artifact.role }),
		...(artifact.role === "sector" && { pooling: "mean" as const }),
		...(artifact.window && {
			replay: {
				intervalMs: CANDLE_INTERVAL_MS,
				simulator: SIMULATOR_PARAMS,
				...artifact.window,
				evalEpsilon: EVAL_EPSILON,
			},
		}),
	};
}

export function summarizeModel(manifest: ModelManifest): ModelSummary {
	return {
		symbol: manifest.symbol,
		version: manifest.version,
		createdAt: manifest.createdAt,
		sha256: manifest.weights.sha256,
		metrics: manifest.metrics,
	};
}
