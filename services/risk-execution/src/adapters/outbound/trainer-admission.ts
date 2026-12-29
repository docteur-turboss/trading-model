import { stat } from "node:fs/promises";
import { join } from "node:path";
import { CandleInterval } from "@trading-model/contracts/market-data.types";
import {
	MANIFEST_FILE,
	readModelManifest,
} from "@trading-model/model-runtime/model-artifact-reader";
import type { AdmissionPort } from "../../domain/ports";

type Admission = Awaited<ReturnType<AdmissionPort["admission"]>>;

/** A bar length the scraper serves; any other is unknown, so the reader and the age check both fall back to `haltAgeMs`. */
const knownBar = (ms?: number): number | undefined =>
	CandleInterval.values().some((value) => CandleInterval.toMs(value) === ms)
		? ms
		: undefined;

/**
 * Reads `admission.admissible` of the model manifest from the artifact store (ADR-0069, ADR-0089); absent or unreadable means not admissible.
 * Keeps one admission per symbol, reread when the version or the manifest mtime changes.
 */
export class TrainerAdmission implements AdmissionPort {
	private readonly _cache = new Map<
		string,
		{ version: string; mtimeMs: number; admission: Admission }
	>();

	constructor(private readonly _modelDir: string) {}

	async admission(symbol: string, version: string): Promise<Admission> {
		// biome-ignore lint/plugin: a failed stat only disables the cache; the reader then reads the same path and propagates its error.
		const mtimeMs = await stat(
			join(this._modelDir, symbol, version, MANIFEST_FILE)
		).then(
			(file) => file.mtimeMs,
			() => undefined
		);
		const hit = this._cache.get(symbol);
		if (hit?.version === version && hit.mtimeMs === mtimeMs) {
			return hit.admission;
		}
		this._cache.delete(symbol);
		const stored = await readModelManifest(this._modelDir, symbol, version);
		const initialCash = stored?.replay?.simulator.initialCash;
		const admission = {
			testDrawdownRatio:
				stored && initialCash
					? stored.metrics.maxDrawdown / initialCash
					: undefined,
			admissible: stored?.admission?.admissible === true,
			barMs: knownBar(stored?.replay?.intervalMs),
		};
		if (stored && mtimeMs !== undefined) {
			this._cache.set(symbol, { version, mtimeMs, admission });
		}
		return admission;
	}
}
