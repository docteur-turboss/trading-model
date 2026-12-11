import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { z } from "zod";
import { type ModelManifestData, ModelManifestSchema } from "./model-manifest";

export const WEIGHTS_FILE = "weights.f32";
export const MANIFEST_FILE = "manifest.json";
/** `<UTC yyyymmddThhmmssZ>-<first 12 hex of the weights sha256>`. */
export const MODEL_VERSION_PATTERN = /^\d{8}T\d{6}Z-[0-9a-f]{12}$/;
/** Symbols are path segments: letters, digits, `.`, `_` and `-`, starting with a letter or digit (no `.`, `..`). */
export const MODEL_SYMBOL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Bytes of one artifact file of the store the trainer writes (ADR-0022, ADR-0089).
 * `undefined` when the file is absent or the names are not valid path segments;
 * any other error is rethrown.
 */
export async function readModelFile(
	root: string,
	symbol: string,
	version: string,
	file: string
): Promise<Buffer | undefined> {
	if (
		!(MODEL_SYMBOL_PATTERN.test(symbol) && MODEL_VERSION_PATTERN.test(version))
	) {
		return;
	}
	try {
		return await readFile(join(root, symbol, version, file));
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
			return;
		}
		throw err;
	}
}

/** Manifest of a version; `undefined` when absent, throws when it fails the shared schema. */
export async function readModelManifest(
	root: string,
	symbol: string,
	version: string
): Promise<ModelManifestData | undefined> {
	const json = await readModelFile(root, symbol, version, MANIFEST_FILE);
	return json
		? ModelManifestSchema.parse(JSON.parse(json.toString("utf8")))
		: undefined;
}

export class ModelArtifactReader<Manifest> {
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

	async weights(symbol: string, version: string): Promise<{ bytes: Buffer }> {
		const bytes = await readModelFile(
			this._modelDir,
			symbol,
			version,
			WEIGHTS_FILE
		);
		if (!bytes) {
			throw new Error(`No weights of ${symbol}/${version} in the store`);
		}
		return { bytes };
	}
}
