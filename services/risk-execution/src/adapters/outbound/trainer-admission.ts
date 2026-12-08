import { CandleInterval } from "@trading-model/contracts/market-data.types";
import { readModelManifest } from "@trading-model/model-runtime/model-artifact-reader";
import type { AdmissionPort } from "../../domain/ports";

/** A bar length the scraper serves; any other is unknown, so the reader and the age check both fall back to `haltAgeMs`. */
const knownBar = (ms?: number): number | undefined =>
	CandleInterval.values().some((value) => CandleInterval.toMs(value) === ms)
		? ms
		: undefined;

/** Reads `admission.admissible` of the model manifest from the artifact store (ADR-0069, ADR-0089); absent or unreadable means not admissible. */
export class TrainerAdmission implements AdmissionPort {
	constructor(private readonly _modelDir: string) {}

	async admission(
		symbol: string,
		version: string
	): Promise<{
		admissible: boolean;
		barMs?: number;
		testDrawdownRatio?: number;
	}> {
		const stored = await readModelManifest(this._modelDir, symbol, version);
		const initialCash = stored?.replay?.simulator.initialCash;
		return {
			testDrawdownRatio:
				stored && initialCash
					? stored.metrics.maxDrawdown / initialCash
					: undefined,
			admissible: stored?.admission?.admissible === true,
			barMs: knownBar(stored?.replay?.intervalMs),
		};
	}
}
