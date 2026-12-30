import { createHash } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	open,
	readdir,
	rename,
	rm,
	stat,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { normalizeError } from "@trading-model/contracts/errors";
import { getLogger } from "@trading-model/contracts/logger-registry";
import {
	MANIFEST_FILE,
	MODEL_SYMBOL_PATTERN,
	MODEL_VERSION_PATTERN,
	readModelFile,
	WEIGHTS_FILE,
} from "@trading-model/model-runtime/model-artifact-reader";
import { MODEL_ARTIFACTS_TOTAL } from "../../config/metrics";
import type { AllocationTrace } from "../../domain/genetic-algorithm/allocator";
import {
	buildModelManifest,
	type ModelManifest,
	type ModelSummary,
	modelVersion,
	type NewModelArtifact,
	summarizeModel,
} from "../../domain/model-artifact";
import type { ModelArtifactStorePort } from "../../domain/ports/model-artifact-store.port";

const ALLOCATION_FILE = "allocation.json";
const TMP_PREFIX = ".tmp-";
/** A temporary directory older than this was left by a crash mid-write. */
const STALE_TMP_MS = 60 * 60 * 1000;

interface FileModelArtifactStoreOptions {
	/** `TRAINER_MODEL_DIR`: one directory per symbol, one per version. */
	root: string;
	/** Versions kept per symbol (`TRAINER_MODEL_RETENTION`). */
	retention: number;
	/** `symbol@version` entries of `PROMOTED_MODELS` (ADR-0087 §2): never pruned. */
	promoted?: ReadonlySet<string>;
	now?: () => Date;
}

/** Weights as float32 little-endian, whatever the platform's byte order. */
function toLittleEndian(weights: Float32Array): Buffer {
	const bytes = Buffer.alloc(weights.length * 4);
	for (let i = 0; i < weights.length; i++) {
		bytes.writeFloatLE(weights[i], i * 4);
	}
	return bytes;
}

/** `undefined` when the path is missing; any other error is rethrown. */
async function unlessMissing<TValue>(
	op: Promise<TValue>
): Promise<TValue | undefined> {
	try {
		return await op;
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
			return;
		}
		throw err;
	}
}

/** Written and flushed to disk: a node crash after the rename leaves no truncated file. */
async function writeDurable(
	path: string,
	data: string | Buffer
): Promise<void> {
	const file = await open(path, "w");
	try {
		await file.writeFile(data);
		await file.sync();
	} finally {
		await file.close();
	}
}

/** Flushes a directory entry; skipped where the platform cannot sync a directory (Windows: `EISDIR`/`EPERM`/`EINVAL`). */
async function syncDir(dir: string): Promise<void> {
	try {
		const handle = await open(dir, "r");
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code !== "EISDIR" && code !== "EPERM" && code !== "EINVAL") {
			throw err;
		}
	}
}

/**
 * Model artifacts on a filesystem that outlives the trainer pod (the
 * ReadWriteMany checkpoint volume, ADR-0022). A version is written in a
 * temporary directory and renamed into place: readers never see a partial
 * artifact, and a version is never overwritten.
 */
export class FileModelArtifactStore implements ModelArtifactStorePort {
	private readonly _now: () => Date;

	constructor(private readonly _options: FileModelArtifactStoreOptions) {
		this._now = _options.now ?? (() => new Date());
	}

	async save(artifact: NewModelArtifact): Promise<ModelSummary> {
		const symbolDir = this._symbolDir(artifact.symbol);
		if (!symbolDir) {
			throw new RangeError(`Invalid model symbol "${artifact.symbol}"`);
		}
		const bytes = toLittleEndian(artifact.weights);
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		const createdAt = this._now();
		const version = modelVersion(createdAt, sha256);
		const manifest = buildModelManifest(artifact, {
			version,
			createdAt,
			sha256,
		});

		await mkdir(symbolDir, { recursive: true });
		const target = join(symbolDir, version);
		const tmp = await mkdtemp(join(symbolDir, TMP_PREFIX));
		try {
			await writeDurable(join(tmp, WEIGHTS_FILE), bytes);
			await writeDurable(
				join(tmp, MANIFEST_FILE),
				`${JSON.stringify(manifest, null, 2)}\n`
			);
			if (artifact.allocation) {
				await writeDurable(
					join(tmp, ALLOCATION_FILE),
					JSON.stringify(artifact.allocation)
				);
			}
			await syncDir(tmp);
			await this._moveIntoPlace(tmp, target);
			await syncDir(symbolDir);
		} finally {
			await rm(tmp, { recursive: true, force: true });
		}
		await this._prune(symbolDir);
		return summarizeModel(manifest);
	}

	async list(symbol: string): Promise<ModelSummary[]> {
		const symbolDir = this._symbolDir(symbol);
		if (!symbolDir) {
			return [];
		}
		const manifests = await Promise.all(
			(await this._versions(symbolDir)).map((version) =>
				this._readable(symbol, version)
			)
		);
		return manifests
			.filter((manifest): manifest is ModelManifest => manifest !== undefined)
			.map(summarizeModel);
	}

	async count(symbol: string): Promise<number> {
		const symbolDir = this._symbolDir(symbol);
		return symbolDir ? (await this._versions(symbolDir)).length : 0;
	}

	async latest(symbol: string): Promise<ModelManifest | undefined> {
		const symbolDir = this._symbolDir(symbol);
		if (!symbolDir) {
			return;
		}
		for (const version of await this._versions(symbolDir)) {
			const manifest = await this._readable(symbol, version);
			if (manifest) {
				return manifest;
			}
		}
	}

	/** Manifests are immutable: an unreadable one never heals, so it is counted, logged and skipped. */
	private async _readable(
		symbol: string,
		version: string
	): Promise<ModelManifest | undefined> {
		try {
			return await this.manifest(symbol, version);
		} catch (err) {
			MODEL_ARTIFACTS_TOTAL.inc({ result: "unreadable" });
			getLogger().warn("Unreadable model manifest skipped", {
				context: { symbol, version, err: normalizeError(err).message },
			});
		}
	}

	async manifest(
		symbol: string,
		version: string
	): Promise<ModelManifest | undefined> {
		const json = await readModelFile(
			this._options.root,
			symbol,
			version,
			MANIFEST_FILE
		);
		return json
			? (JSON.parse(json.toString("utf8")) as ModelManifest)
			: undefined;
	}

	async allocation(
		symbol: string,
		version: string
	): Promise<AllocationTrace | undefined> {
		const json = await readModelFile(
			this._options.root,
			symbol,
			version,
			ALLOCATION_FILE
		);
		return json ? JSON.parse(json.toString("utf8")) : undefined;
	}

	/** `undefined` for a name that is not a valid symbol: no path escapes the root. */
	private _symbolDir(symbol: string): string | undefined {
		return MODEL_SYMBOL_PATTERN.test(symbol)
			? join(this._options.root, symbol)
			: undefined;
	}

	/** Another replica may have written the same version (same weights, same second). */
	private async _moveIntoPlace(tmp: string, target: string): Promise<void> {
		if (await unlessMissing(stat(target))) {
			return;
		}
		await rename(tmp, target);
	}

	/** Versions of a symbol directory, newest first. */
	private async _versions(symbolDir: string): Promise<string[]> {
		const names = (await unlessMissing(readdir(symbolDir))) ?? [];
		return names
			.filter((name) => MODEL_VERSION_PATTERN.test(name))
			.sort()
			.reverse();
	}

	/** Versions of `symbol` named in the `components` of a stored sector manager (its analysts, ADR-0076 §7). */
	private async _cited(symbol: string): Promise<Set<string>> {
		const cited = new Set<string>();
		const dirs = await readdir(this._options.root, { withFileTypes: true });
		for (const dir of dirs.filter((entry) => entry.isDirectory())) {
			const versions = await this._versions(join(this._options.root, dir.name));
			const manifests = await Promise.all(
				// An unreadable manifest is skipped, as in `latest()`: it must not fail `save`.
				versions.map((version) => this._readable(dir.name, version))
			);
			for (const component of manifests.flatMap(
				(item) => item?.components ?? []
			)) {
				if (component.symbol === symbol) {
					cited.add(component.version);
				}
			}
		}
		return cited;
	}

	/**
	 * Keeps the newest versions, and removes what a crash mid-write left. A
	 * version of an analyst, encoder or sector a stored model names in its `components`, and a promoted version, are kept (ADR-0022).
	 */
	private async _prune(symbolDir: string): Promise<void> {
		const symbol = basename(symbolDir);
		const old = (await this._versions(symbolDir)).slice(
			this._options.retention
		);
		const cited =
			old.length && /^(analyst|encoder|sector)\./.test(symbol)
				? await this._cited(symbol)
				: new Set<string>();
		const kept = (item: string) =>
			cited.has(item) || this._options.promoted?.has(`${symbol}@${item}`);
		for (const version of old.filter((item) => !kept(item))) {
			await rm(join(symbolDir, version), { recursive: true, force: true });
		}
		const now = this._now().getTime();
		for (const name of await readdir(symbolDir)) {
			if (!name.startsWith(TMP_PREFIX)) {
				continue;
			}
			const path = join(symbolDir, name);
			// `undefined` once another replica renamed or removed it meanwhile.
			const modified = (await unlessMissing(stat(path)))?.mtimeMs;
			if (modified !== undefined && now - modified > STALE_TMP_MS) {
				await rm(path, { recursive: true, force: true });
			}
		}
	}
}
