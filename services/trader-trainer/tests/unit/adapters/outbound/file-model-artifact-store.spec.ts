import { createHash } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { FEATURE_LAYOUT } from "@trading-model/model-runtime/feature-vector-codec";
import { MODEL_VERSION_PATTERN } from "@trading-model/model-runtime/model-artifact-reader";
import { FileModelArtifactStore } from "../../../../src/adapters/outbound/file-model-artifact-store";
import { MODEL_ARTIFACTS_TOTAL } from "../../../../src/config/metrics";
import type { NewModelArtifact } from "../../../../src/domain/model-artifact";
import { AGENT } from "../../../support/app-fixtures";

function artifact(weights: number[], symbol = "BTCUSDT"): NewModelArtifact {
	return {
		symbol,
		instanceId: "trader-trainer-1",
		bestGenome: {
			id: "g-1",
			network: { inputDim: 18, outputDim: 3 },
			rl: { gamma: 0.99 },
			trainedWeights: new Float32Array(weights),
		} as never,
		weights: new Float32Array(weights),
		features: FEATURE_LAYOUT,
		normalization: { candle: { close: { count: 3, mean: 1, m2: 0 } } },
		summary: { ...AGENT, generation: 7, fitness: 1.25 } as never,
	};
}

describe("FileModelArtifactStore", () => {
	let root: string;
	let clock: Date;
	let store: FileModelArtifactStore;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "models-"));
		clock = new Date("2026-10-29T10:15:30.123Z");
		store = new FileModelArtifactStore({
			root,
			retention: 2,
			now: () => clock,
		});
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it("keeps the allocation next to the manifest, absent for other versions", async () => {
		const allocation = {
			segment: "validation" as const,
			from: 1,
			to: 2,
			timestamps: [1, 2],
			shares: [[0.5], [0.25]],
		};
		const kept = await store.save({ ...artifact([1]), allocation });
		clock = new Date("2026-10-29T10:15:31.123Z");
		const plain = await store.save(artifact([2]));

		expect(await store.allocation("BTCUSDT", kept.version)).toEqual(allocation);
		expect(await store.allocation("BTCUSDT", plain.version)).toBeUndefined();
	});

	it("writes the weights as float32 little-endian and the manifest next to them", async () => {
		const summary = await store.save(artifact([0.5, -0.25, 1]));

		expect(summary.version).toMatch(MODEL_VERSION_PATTERN);
		expect(summary.version.startsWith("20261029T101530Z-")).toBe(true);
		const dir = join(root, "BTCUSDT", summary.version);
		const bytes = await readFile(join(dir, "weights.f32"));
		expect(bytes.length).toBe(12);
		expect([0, 4, 8].map((offset) => bytes.readFloatLE(offset))).toEqual([
			0.5, -0.25, 1,
		]);
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		expect(summary.sha256).toBe(sha256);
		expect(summary.version.endsWith(sha256.slice(0, 12))).toBe(true);

		const manifest = JSON.parse(
			await readFile(join(dir, "manifest.json"), "utf8")
		);
		expect(manifest).toMatchObject({
			formatVersion: 1,
			symbol: "BTCUSDT",
			createdAt: "2026-10-29T10:15:30.123Z",
			producedBy: { instanceId: "trader-trainer-1" },
			weights: { file: "weights.f32", dtype: "float32-le", length: 3, sha256 },
			genome: { id: "g-1", network: { inputDim: 18 } },
			features: { dim: 18 },
			normalization: { candle: { close: { count: 3 } } },
			metrics: { generation: 7, fitness: 1.25, sharpe: 0.8, maxDrawdown: 3.5 },
		});
		expect(manifest.genome).not.toHaveProperty("trainedWeights");
	});

	it("lists the versions newest first and keeps only the retention", async () => {
		const versions: string[] = [];
		for (const second of [1, 2, 3]) {
			clock = new Date(`2026-10-29T10:15:0${second}.000Z`);
			versions.push((await store.save(artifact([second]))).version);
		}

		const listed = await store.list("BTCUSDT");

		expect(listed.map((model) => model.version)).toEqual([
			versions[2],
			versions[1],
		]);
		expect(await store.manifest("BTCUSDT", versions[0])).toBeUndefined();
		expect((await store.latest("BTCUSDT"))?.version).toBe(versions[2]);
		expect(await store.latest("ETHUSDT")).toBeUndefined();
	});

	it("skips an unreadable newest manifest and serves the previous version", async () => {
		const older = await store.save(artifact([1]));
		clock = new Date("2026-10-29T10:15:31.000Z");
		const newest = await store.save(artifact([2]));
		await writeFile(
			join(root, "BTCUSDT", newest.version, "manifest.json"),
			"{"
		);

		expect((await store.latest("BTCUSDT"))?.version).toBe(older.version);
		const metric = await MODEL_ARTIFACTS_TOTAL.get();
		expect(
			metric.values.find((v) => v.labels.result === "unreadable")?.value
		).toBe(1);
	});

	it("lists the readable versions around an unreadable manifest, and still counts it", async () => {
		const broken = await store.save(artifact([1]));
		clock = new Date("2026-10-29T10:15:31.000Z");
		const last = await store.save(artifact([2]));
		await writeFile(
			join(root, "BTCUSDT", broken.version, "manifest.json"),
			"{"
		);

		expect((await store.list("BTCUSDT")).map((m) => m.version)).toEqual([
			last.version,
		]);
		expect(await store.count("BTCUSDT")).toBe(2);
	});

	it("prunes an analyst beyond the retention even when another symbol has an unreadable manifest", async () => {
		const broken = await store.save(artifact([0]));
		await writeFile(
			join(root, "BTCUSDT", broken.version, "manifest.json"),
			"{"
		);
		for (const second of [1, 2, 3]) {
			clock = new Date(`2026-10-29T10:16:0${second}.000Z`);
			await store.save(artifact([second], "analyst.BTCUSDT"));
		}

		expect(await store.list("analyst.BTCUSDT")).toHaveLength(2);
	});

	it("keeps an analyst version a stored sector manager names beyond the retention (ADR-0022)", async () => {
		const cited = await store.save(artifact([0], "analyst.BTCUSDT"));
		await store.save({
			...artifact([9], "sector.crypto.crypto"),
			role: "sector",
			components: [
				{
					role: "analyst",
					id: cited.symbol,
					symbol: cited.symbol,
					version: cited.version,
					sha256: cited.sha256,
				},
			],
		});
		for (const second of [1, 2, 3]) {
			clock = new Date(`2026-10-29T10:16:0${second}.000Z`);
			await store.save(artifact([second], "analyst.BTCUSDT"));
		}

		const kept = await store.list("analyst.BTCUSDT");

		expect(kept.map((model) => model.version)).toHaveLength(3);
		expect(
			await store.manifest("analyst.BTCUSDT", cited.version)
		).toBeDefined();
		expect(await store.latest("sector.crypto.crypto")).toMatchObject({
			role: "sector",
			pooling: "mean",
		});
	});

	it("keeps an encoder version an asset model names beyond the retention (immutable component)", async () => {
		const cited = await store.save(artifact([0], "encoder.market"));
		await store.save({
			...artifact([9]),
			components: [
				{
					role: "encoder",
					id: cited.symbol,
					symbol: cited.symbol,
					version: cited.version,
					sha256: cited.sha256,
				},
			],
		});
		for (const second of [1, 2, 3]) {
			clock = new Date(`2026-10-29T10:16:0${second}.000Z`);
			await store.save(artifact([second], "encoder.market"));
		}

		expect(await store.list("encoder.market")).toHaveLength(3);
		expect(await store.manifest("encoder.market", cited.version)).toBeDefined();
	});

	it("keeps a sector version an allocator names beyond the retention (ADR-0022)", async () => {
		const cited = await store.save(artifact([0], "sector.crypto.defi"));
		await store.save({
			...artifact([9]),
			components: [
				{
					role: "sector",
					id: cited.symbol,
					symbol: cited.symbol,
					version: cited.version,
					sha256: cited.sha256,
				},
			],
		});
		for (const second of [1, 2, 3]) {
			clock = new Date(`2026-10-29T10:16:0${second}.000Z`);
			await store.save(artifact([second], "sector.crypto.defi"));
		}

		expect(await store.list("sector.crypto.defi")).toHaveLength(3);
		expect(
			await store.manifest("sector.crypto.defi", cited.version)
		).toBeDefined();
	});

	it("keeps a promoted version beyond the retention, prunes the others", async () => {
		const save = async (target: FileModelArtifactStore, second: number) => {
			clock = new Date(Date.UTC(2026, 9, 29, 10, 17, second));
			return (await target.save(artifact([second]))).version;
		};
		const promotedVersion = await save(store, 0);
		const dropped = await save(store, 1);
		const promoting = new FileModelArtifactStore({
			root,
			retention: 20,
			promoted: new Set([`BTCUSDT@${promotedVersion}`]),
			now: () => clock,
		});
		for (let second = 2; second < 22; second++) {
			await save(promoting, second);
		}

		const kept = (await store.list("BTCUSDT")).map((model) => model.version);

		expect(kept).toHaveLength(21);
		expect(kept).toContain(promotedVersion);
		expect(kept).not.toContain(dropped);
	}, 20_000);

	it("writes a version once: the same weights in the same second are the same artifact", async () => {
		const first = await store.save(artifact([1, 2]));
		const second = await store.save(artifact([1, 2]));

		expect(second.version).toBe(first.version);
		expect(await readdir(join(root, "BTCUSDT"))).toEqual([first.version]);
	});

	it("never resolves a path outside the root", async () => {
		await store.save(artifact([1]));

		await expect(store.save(artifact([1], "../../escape"))).rejects.toThrow(
			"Invalid model symbol"
		);
		expect(await store.list("../../BTCUSDT")).toEqual([]);
		expect(
			await store.manifest("BTCUSDT", "../../../etc/passwd")
		).toBeUndefined();
	});

	it("rethrows a filesystem error other than a missing path", async () => {
		// A file where the symbol directory belongs: readdir fails with ENOTDIR.
		await writeFile(join(root, "BTCUSDT"), "");
		await expect(store.list("BTCUSDT")).rejects.toMatchObject({
			code: "ENOTDIR",
		});
	});

	it("removes what a crash mid-write left once it is stale, not a write in progress", async () => {
		const symbolDir = join(root, "BTCUSDT");
		await mkdir(join(symbolDir, ".tmp-stale"), { recursive: true });
		await mkdir(join(symbolDir, ".tmp-fresh"), { recursive: true });
		const twoHoursAgo = new Date(clock.getTime() - 2 * 60 * 60 * 1000);
		await utimes(join(symbolDir, ".tmp-stale"), twoHoursAgo, twoHoursAgo);
		await utimes(join(symbolDir, ".tmp-fresh"), clock, clock);

		const { version } = await store.save(artifact([1]));

		expect((await readdir(symbolDir)).sort()).toEqual(
			[".tmp-fresh", version].sort()
		);
	});
});
