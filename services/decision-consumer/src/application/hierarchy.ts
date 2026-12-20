import type { CandleData } from "@trading-model/contracts/market-data.types";
import { marketInputDim } from "@trading-model/model-runtime/agent/decision-events";
import { DEFAULT_MAX_EXPOSURE_FRACTION } from "@trading-model/model-runtime/env/wallet-config";
import type { ModelArtifactReader } from "@trading-model/model-runtime/model-artifact-reader";
import {
	isSupportedInterval,
	type ModelManifest,
	verifyModel,
} from "@trading-model/model-runtime/model-manifest";
import { withEncoderComponents } from "@trading-model/model-runtime/neural-network/encoder-layout";
import {
	replaySectors,
	type SectorNetwork,
} from "@trading-model/model-runtime/sector-replay";

type Trainer = Pick<ModelArtifactReader<ModelManifest>, "manifest" | "weights">;
type Sectors = Parameters<typeof replaySectors>[0]["sectors"];

/** The allocator, its managers and its analysts as loaded once, without candles (ADR-0076 §7). */
export interface Hierarchy {
	manifest: ModelManifest;
	network: SectorNetwork;
	intervalMs: number;
	sectors: {
		manager: SectorNetwork;
		pooling: NonNullable<ModelManifest["pooling"]>;
		assets: { symbol: string; analyst: SectorNetwork }[];
	}[];
}

/** Market symbol of an analyst model (`analyst.BTCUSDT`). */
const marketSymbol = (analyst: string): string =>
	analyst.replace(/^analyst\./, "");

/** A weights file that fails verifyModel (sha256, length, manifest): refused, not retried. */
export class WeightsRefusedError extends Error {}

/** Reads a model and checks its weights against its manifest and the version asked (sha256). */
async function read(
	trainer: Trainer,
	ref: { symbol: string; version: string }
) {
	const [manifest, weights] = await Promise.all([
		trainer.manifest(ref.symbol, ref.version),
		trainer.weights(ref.symbol, ref.version),
	]);
	try {
		verifyModel({ model: ref, manifest, weights: weights.bytes });
	} catch (error) {
		throw new WeightsRefusedError((error as Error).message);
	}
	return {
		manifest,
		network: {
			genome: manifest.genome,
			// A copy: float32 needs 4-byte alignment, a Buffer slice may not have it.
			weights: await withEncoderComponents(
				trainer,
				manifest,
				new Float32Array(new Uint8Array(weights.bytes).buffer)
			),
		},
	};
}

const components = (manifest: ModelManifest) =>
	(manifest.components ?? []).flatMap(({ symbol, version, role }) =>
		symbol && role !== "encoder" ? [{ symbol, version }] : []
	);

/**
 * Loads the promoted allocator and the exact versions of its components, every
 * weights file verified. Answers the reason when the hierarchy must not decide:
 * allocator not admissible (ADR-0069), unsupported interval, or a component
 * the decider cannot run. A weights file that fails its sha256 throws WeightsRefusedError.
 */
export async function loadHierarchy(
	trainer: Trainer,
	ref: { symbol: string; version: string }
): Promise<Hierarchy | string> {
	const { manifest, network } = await read(trainer, ref);
	if (manifest.role !== "allocator") {
		return "not-allocator";
	}
	if (manifest.admission?.admissible !== true) {
		return "not-admissible";
	}
	const intervalMs = manifest.replay?.intervalMs;
	const refs = components(manifest);
	if (refs.length === 0) {
		return "no-components";
	}
	if (
		intervalMs === undefined ||
		!isSupportedInterval(intervalMs) ||
		refs.length !== (manifest.components ?? []).length
	) {
		return "unsupported-interval";
	}
	const sectors: Hierarchy["sectors"] = [];
	for (const sectorRef of refs) {
		const sector = await read(trainer, sectorRef);
		const analysts = components(sector.manifest);
		if (sector.manifest.role !== "sector" || analysts.length === 0) {
			return "no-components";
		}
		const assets = [];
		for (const analystRef of analysts) {
			const analyst = await read(trainer, analystRef);
			// The decider feeds market features only: a signal-trained analyst has more inputs.
			if (
				analyst.network.genome.network.inputDim >
				marketInputDim(analyst.network.genome.rl.horizon)
			) {
				return "incompatible-features";
			}
			assets.push({ symbol: analystRef.symbol, analyst: analyst.network });
		}
		sectors.push({
			manager: sector.network,
			pooling: sector.manifest.pooling ?? "mean+max",
			assets,
		});
	}
	return { manifest, network, intervalMs, sectors };
}

/** Every market symbol the hierarchy decides. */
export const hierarchySymbols = (hierarchy: Hierarchy): string[] =>
	hierarchy.sectors.flatMap((sector) =>
		sector.assets.map((asset) => marketSymbol(asset.symbol))
	);

/**
 * Target shares of the last bar, from `replaySectors` itself (same networks, same
 * limits, drawdown from `peak`): the weights of the replay, by construction.
 * Also answers the return of the last bar. The risk meter starts from the followed `equity` and `peak`
 * (multiples of `capital`): the window starts with fresh positions, so only the last bar's return is kept.
 */
export function targetShares(input: {
	hierarchy: Hierarchy;
	candles: ReadonlyMap<string, CandleData[]>;
	capital: number;
	/** Followed equity and its high-water mark, multiples of `capital`. */
	equity: number;
	peak: number;
}): { shares: { symbol: string; share: number }[]; barReturn: number } {
	const { hierarchy, capital } = input;
	const { replay, riskLimits: limits } = hierarchy.manifest;
	if (!replay) {
		throw new Error("allocator manifest has no replay window");
	}
	const sectors: Sectors = hierarchy.sectors.map((sector) => ({
		...sector,
		assets: sector.assets.map((asset) => ({
			...asset,
			candles: input.candles.get(marketSymbol(asset.symbol)) ?? [],
		})),
	}));
	let last = {
		shares: [] as { symbol: string; share: number }[],
		barReturn: 1,
	};
	let before = capital;
	replaySectors({
		sectors,
		allocator: {
			network: hierarchy.network,
			limits: {
				...limits,
				maxExposureFraction:
					limits?.maxExposureFraction ?? DEFAULT_MAX_EXPOSURE_FRACTION,
				maxConcentration: limits?.maxConcentration ?? 1,
			},
		},
		testFrom: 0,
		simulator: {
			...replay.simulator,
			initialCash: capital,
			maxExposureFraction: limits?.maxExposureFraction,
		},
		peak: (input.peak / input.equity) * capital,
		onBar: ({ targets, equity }) => {
			last = {
				shares: targets.map(({ symbol, share }) => ({
					symbol: marketSymbol(symbol),
					share,
				})),
				barReturn: equity / before,
			};
			before = equity;
		},
	});
	return last;
}
