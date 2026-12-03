import { createHash } from "node:crypto";
import type { z } from "zod";
import {
	readModelFile,
	readModelManifest,
	WEIGHTS_FILE,
} from "../model-artifact-reader";

/** Reads a model from the read-only artifact volume the trainer writes (ADR-0022, ADR-0089); an absent model is an error. */
export class TrainerClient<Manifest> {
	/** `manifest` is the part of the trainer manifest the caller relies on. */
	constructor(
		private readonly _manifest: z.ZodType<Manifest>,
		private readonly _modelDir: string
	) {}

	async manifest(symbol: string, version: string): Promise<Manifest> {
		const stored = await readModelManifest(this._modelDir, symbol, version);
		if (!stored) {
			throw new Error(`No manifest of ${symbol}/${version} in the store`);
		}
		return this._manifest.parse(stored);
	}

	/** Raw weights and their sha256. */
	async weights(
		symbol: string,
		version: string
	): Promise<{ bytes: Buffer; sha256: string }> {
		const bytes = await readModelFile(
			this._modelDir,
			symbol,
			version,
			WEIGHTS_FILE
		);
		if (!bytes) {
			throw new Error(`No weights of ${symbol}/${version} in the store`);
		}
		return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
	}
}
